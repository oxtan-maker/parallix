import { missionId, type Mission } from '../../domain/mission.js';
import { passingIntegrationReceiptApplies } from '../../domain/integration-validation-policy.js';
import { isUnpaidPolicyTestsRepair, policyTestsEvidencePredatesExecution,
  policyTestsRepairOccurrence, sameRepairAuthority, verifiedPolicyTestsReceipt } from '../../domain/repair-coverage.js';
import { repairContractFailure, RepairCheckpointService, TestsRepairEvidenceMissing } from '../repair-checkpoint-service.js';
import { freshGoalCheckRows, type CheckpointData } from '../../domain/checkpoint.js';
import { currentImplementerPaused, currentReviewRound, type ReviewRound } from '../../domain/review.js';
import { reviewedChangeCovers, type ChangeIdentityPort } from '../approval-coverage.js';
import type { MissionStore } from '../domain-ports.js';
import type { IntegrateWorkflowPorts, IntegrationGateRunRecord } from '../ports/integrate-workflow.js';
import type { PolicyTestsRepairProof } from '../ports/repair-checkpoint.js';
import type { RetainedTestsFailure } from '../ports/verification-policy.js';

type Run = Pick<IntegrationGateRunRecord, 'gateRunId' | 'revision' | 'status' | 'outcomes' | 'startedAt' | 'finishedAt'>
  & Partial<Pick<IntegrationGateRunRecord, 'current' | 'carried' | 'gates' | 'configured'>>;
type SettledRun = Run & { gateRunId: string; startedAt: string; finishedAt: string };
type Candidate = { checkout: string; revision: string | null; target: string };

/** A repair recorded by the current approved round can be checked on the unchanged failed revision. */
export function recordedTestsRepairRecheckFailure(mission: Mission, checkout: string, revision: string,
  failure: Extract<RetainedTestsFailure, { kind: 'ready' }>): Error | null {
  const { checkpoints, declaredGates, successCriteria, review } = mission;
  if (!review) { return new Error('Review authority is unavailable for the retained test repair.'); }
  const invalid = repairContractFailure(checkpoints, declaredGates, successCriteria);
  if (invalid) { return new Error(invalid); }
  const round = currentReviewRound(review);
  const scope = { missionId: mission.id, worktree: checkout, failureRevision: revision, runId: failure.runId };
  const pending = checkpoints.filter(cp => isUnpaidPolicyTestsRepair(cp, scope) && policyTestsRepairOccurrence(cp, scope));
  const stale = () => new Error(`The original repair checkpoints no longer match retained test run ${failure.runId} on ${revision}.`);
  if (!pending.length || pending.length !== failure.failedGates.length) { return stale(); }
  for (const gate of failure.failedGates) {
    const matches = pending.filter(cp => cp.repair!.gateKey === gate.key && cp.repair!.command === gate.command);
    if (matches.length !== 1) { return stale(); }
    const [cp] = matches;
    if (cp.repair!.testsAction!.completedAt || cp.repair!.testsAction!.repairedRevision) { return stale(); }
    if (!cp.repair!.evidenceRecorded || !recordingForTurn(cp, round) || !freshGoalCheckRows(cp.goalCheck).length) {
      return new TestsRepairEvidenceMissing(cp.name, failure.runId);
    }
  }
  return null;
}

/** The active approval, completed occurrence, and live candidate must describe one repair. */
export function completedApprovalRepair(mission: Mission, worktree: string, candidate: string | null,
  sameReviewedChange: ChangeIdentityPort['sameReviewedChange']) {
  if (mission.status !== 'active' || !mission.review || !candidate) { return null; }
  const round = currentReviewRound(mission.review);
  const { decision } = round;
  if (decision?.kind !== 'approved' || !decision.revision || decision.revocation) { return null; }
  const approved = { ...round.subject, revision: decision.revision };
  const completion = completedTestsRepair(mission, round, worktree, revision =>
    reviewedChangeCovers(sameReviewedChange, approved, revision), decision.decidedAt);
  return completion?.revision === candidate ? completion : null;
}

/** Read the latest tests repair for this round from the same checkpoints the completion owner writes. */
export function completedTestsRepair(mission: Mission, round: ReviewRound, worktree: string,
  coversFailure: (_revision: string) => boolean, approvedAt?: string) {
  if (mission.assignee !== round.implementer || mission.review && currentImplementerPaused(mission.review, round.implementer)) { return null; }
  const latest = mission.checkpoints.findLast(cp => {
    const occurrence = cp.repair?.occurrence;
    return cp.repair?.testsAction && occurrence?.worktree === worktree && occurrence.failureRevision
      && (cp.recording ? recordingForTurn(cp, round) : coversFailure(occurrence.failureRevision));
  })?.repair;
  if (!latest) { return null; }
  const incident = mission.checkpoints.filter(cp => cp.repair?.testsAction && cp.repair.incidentId === latest.incidentId);
  const revision = incident.find(cp => cp.repair?.testsAction?.repairedRevision)?.repair?.testsAction?.repairedRevision;
  if (!revision) { return null; }
  const valid = incident.every(cp => sameCompletedRepairScope(mission, cp, worktree, coversFailure)
    && completionMatchesTurn(round, cp, revision, approvedAt));
  return valid ? { incidentId: latest.incidentId, revision } : null;
}

function sameCompletedRepairScope(mission: Mission, cp: CheckpointData, worktree: string,
  coversFailure: (_revision: string) => boolean): boolean {
  const { occurrence, authorizedGates, authorizedCriteria, blocker } = cp.repair!;
  return cp.missionId === mission.id && !blocker && occurrence?.worktree === worktree
    && Boolean(occurrence.failureRevision && coversFailure(occurrence.failureRevision))
    && sameRepairAuthority(authorizedGates, mission.declaredGates ?? [])
    && sameRepairAuthority(authorizedCriteria, mission.successCriteria ?? []);
}

function completionMatchesTurn(round: ReviewRound, cp: CheckpointData, revision: string, approvedAt?: string): boolean {
  const { testsAction } = cp.repair!;
  if (!testsAction?.repairedRevision) { return !!verifiedPolicyTestsReceipt(cp) && !testsAction?.completedAt; }
  const recording = recordingForTurn(cp, round);
  return Boolean(recording && testsAction.repairedRevision === revision && testsAction.completedAt
    && (!testsAction.implementer || testsAction.implementer === round.implementer)
    && (!approvedAt || Date.parse(recording.recordedAt) >= Date.parse(approvedAt)));
}

function recordingForTurn(cp: CheckpointData, round: ReviewRound): CheckpointData['recording'] {
  return cp.recording?.recordedRound === round.number ? cp.recording : undefined;
}

/** Retry the existing handoff after a committed repair outlives its implementer process. */
export async function resumeTestsRepairHandoffs(store: MissionStore, slug: string, git: IntegrateWorkflowPorts['git'],
  { checkout, revision }: Candidate): Promise<void> {
  if (!revision) { return; }
  const loaded = await store.load(missionId(slug));
  if (loaded.kind !== 'found') { return; }
  const scope = { missionId: loaded.mission.id, worktree: checkout };
  const incomplete = loaded.mission.checkpoints.filter(cp =>
    isUnpaidPolicyTestsRepair(cp, scope) && !cp.repair?.testsAction?.completedAt);
  const service = new RepairCheckpointService(store);
  for (const [runId, repairs] of Map.groupBy(incomplete, cp => cp.repair!.incidentId)) {
    if (repairs.every(cp => {
      const occurrence = policyTestsRepairOccurrence(cp, { ...scope, runId });
      if (!occurrence) { return false; }
      const failedAt = commitInCandidate(git, checkout, occurrence.failureRevision, revision);
      return failedAt !== null && failedAt !== revision;
    })) {
      await service.completeTestsRepair(slug, runId, revision, {
        sameReviewedChange: (from, to, target, source) => git.sameReviewedChange?.(checkout, from, to, target, source) === true,
      });
    }
  }
}

/** Apply a settled run and report if a matching gate ran before its checkpoint evidence was ready. */
export async function reconcileTestRepairCheckpoints(store: MissionStore, slug: string,
  ports: Pick<IntegrateWorkflowPorts, 'gates' | 'git'>, candidate: Candidate,
  run: Run | IntegrationGateRunRecord | null | undefined): Promise<boolean> {
  const revision = candidate.revision;
  if (!revision || !isSettledRun(run)) { return false; }
  const loaded = await store.load(missionId(slug));
  if (loaded.kind !== 'found') { return false; }
  const scope = { missionId: loaded.mission.id, worktree: candidate.checkout };
  const pending = loaded.mission.checkpoints.filter(cp => {
    const runId = cp.repair?.incidentId;
    return runId && runId !== run.gateRunId && isUnpaidPolicyTestsRepair(cp, scope)
      && policyTestsRepairOccurrence(cp, { ...scope, runId });
  });
  if (!pending.length) { return false; }
  const configured = ports.gates.loadPhaseGates(candidate.checkout, 'preIntegration');
  if (!runCoversCandidate(run, revision, configured)) { return false; }
  const service = new RepairCheckpointService(store);
  const checks: { name: string; proof: PolicyTestsRepairProof }[] = [];
  let needsFreshRun = false;
  for (const cp of pending) {
    const outcome = passingRepairOutcome(run, cp, configured);
    if (!outcome) { continue; }
    if (!testRunMatchesRepair(ports.git, candidate, cp, run.revision)) { continue; }
    const snapshot = await service.prepareVerification(slug, cp.name, { worktree: candidate.checkout, executionRevision: run.revision });
    if (!snapshot || snapshot.checkpointEvidenceRevision !== cp.recording?.missionRevision) { continue; }
    // A carried pass covers the plan but did not execute after this repair's evidence was recorded.
    if (outcome.reusedFrom || !policyTestsEvidencePredatesExecution(cp, run.startedAt)) { needsFreshRun = true; continue; }
    checks.push({ name: cp.name, proof: { snapshot, command: outcome.command, revisionAfter: run.revision, execution: {
      id: run.gateRunId, producer: 'policy-tests-gate-run', gateKey: outcome.key, startedAt: run.startedAt,
      completedAt: run.finishedAt, exitCode: 0,
    } } });
  }
  if (checks.length) { await service.verifyPolicyTests(slug, checks); }
  return needsFreshRun;
}

function runCoversCandidate(run: SettledRun, revision: string, configured: IntegrationGateRunRecord['gates']): boolean {
  if (run.revision === revision) { return true; }
  if (!run.current || !run.gates) { return false; }
  return passingIntegrationReceiptApplies({ ...run, current: true, carried: run.carried ?? null, gates: run.gates }, revision, configured, 'equivalent');
}

function isSettledRun(run: Run | null | undefined): run is SettledRun {
  return Boolean(run?.gateRunId && run.startedAt && run.finishedAt && (run.status === 'failed' || run.status === 'passed'));
}

function passingRepairOutcome(run: SettledRun, checkpoint: CheckpointData, configured: IntegrationGateRunRecord['gates']) {
  const gate = configured.find(item => item.key === checkpoint.repair?.gateKey && item.command === checkpoint.repair?.command);
  if (!gate) { return null; }
  const matching = run.outcomes.filter(outcome => outcome.key === gate.key);
  return matching.length === 1 && matching[0].command === gate.command && matching[0].exitCode === 0
    && (!matching[0].result || matching[0].result === 'passed') ? matching[0] : null;
}

function testRunMatchesRepair(git: IntegrateWorkflowPorts['git'], { checkout, revision, target }: Candidate, cp: CheckpointData, tested: string): boolean {
  const { testsAction, occurrence } = cp.repair!;
  const repaired = testsAction!.repairedRevision;
  if (repaired) {
    return commitInCandidate(git, checkout, repaired, tested) !== null
      || git.sameReviewedChange?.(checkout, repaired, tested, target) === true;
  }
  // With no committed fix, only a fresh exact run on the failed candidate can settle the occurrence.
  return Boolean(tested === revision && occurrence?.failureRevision
    && commitInCandidate(git, checkout, occurrence.failureRevision, tested) === tested);
}

function commitInCandidate(git: IntegrateWorkflowPorts['git'], checkout: string, original: string, candidate: string): string | null {
  if (original === candidate) { return original; }
  if (![original, candidate].every(revision => /^[0-9a-f]{40,64}$/.test(revision))) { return null; }
  if (git.git(['-C', checkout, 'merge-base', '--is-ancestor', original, candidate]).status === 0) { return original; }
  return git.rebasedCommitInCandidate?.(checkout, original, candidate) ?? null;
}
