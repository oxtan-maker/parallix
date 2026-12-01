import { reviewedChangeCovers, type ChangeIdentityPort } from './approval-coverage.js';
import type { CheckpointEvidenceReferences } from './mission-checkpoint-service.js';
import { findUnverifiableRecordedRow } from './static-evidence.js';
import type { MissionStore } from './domain-ports.js';
import type { OpenRepairCheckpoint, OperatorResumeVerdict, PolicyTestsRepairProof, RepairCheckpointPort, RepairVerificationProof, RepairVerificationScope, RetainedRepairCheckpoint } from './ports/repair-checkpoint.js';
import type { RetainedTestsFailure } from './ports/verification-policy.js';
import { effectiveRepairObligations, repairOccurrence, sameRepairAuthority, sameRepairOccurrence, validCheckpointExecution, type RepairOccurrence } from '../domain/repair-coverage.js';
import { missionId, type Mission } from '../domain/mission.js';
import { currentImplementerPaused, currentReviewRound } from '../domain/review.js';
import { assertInvalidContractBlocker, type InvalidContractBlocker } from '../domain/rebound-policy.js';
import { loadForCommand, isLoaded, writeFailure, type MissionCommandRequest } from './mission-command-support.js';
import { completed, failure, type ApplicationOutcome, type Capability } from './contracts.js';
import { carriedGoalCheckRows, freshGoalCheckRows, missingCheckpointEvidence, type CheckpointData } from '../domain/checkpoint.js';

/** Only inferred completion of a paused repair to the approved patch is withheld. */
function pausedApprovedTestsRepair(mission: Mission, repairs: readonly CheckpointData[], compare: ChangeIdentityPort['sameReviewedChange']): boolean {
  if (mission.status !== 'active' || !mission.review) { return false; }
  const round = currentReviewRound(mission.review);
  const { decision } = round;
  if (decision?.kind !== 'approved' || decision.revocation || !decision.revision || mission.assignee !== round.implementer) { return false; }
  const subject = { ...round.subject, revision: decision.revision };
  return currentImplementerPaused(mission.review, round.implementer) && repairs.some(cp => {
    const failure = cp.repair?.occurrence?.failureRevision;
    return failure && cp.recording?.recordedRound === round.number && reviewedChangeCovers(compare, subject, failure);
  });
}

/** Writing an acknowledged stop is a checkpoint write; the same authority as recording over it. */
const RESUME_CAPABILITY: Capability = 'checkpoint:record';
type CheckpointProof = RepairVerificationProof | PolicyTestsRepairProof;
type CheckWithProof<Proof extends CheckpointProof> = { readonly name: string; readonly proof: Proof };

/** Writes through MissionStore CAS; no legacy documents and no agent-authored proof. */
export class RepairCheckpointService implements RepairCheckpointPort {
  constructor(private readonly _store: MissionStore) {}

  private async load(slug: string) {
    const loaded = await this._store.load(missionId(slug));
    if (loaded.kind !== 'found') { throw new Error(`Cannot persist repair checkpoint: Mission ${slug} is ${loaded.kind}`); }
    return loaded;
  }

  async open(request: OpenRepairCheckpoint) {
    const loaded = await this.load(request.slug);
    if (!loaded.mission.brief) { return null; } // Historical document authority remains separate.
    const checkpoints = loaded.mission.checkpoints;
    const prior = priorRepairCheckpoint(checkpoints, request);
    assertRepairCheckpointOpenAuthority(loaded.mission, checkpoints, prior);
    const name = prior?.name ?? nextRepairCheckpointName(checkpoints);
    const checkpoint = openRepairCheckpoint(loaded.mission, loaded.version, checkpoints, request, prior, name);
    const version = await this._store.save({ ...loaded.mission,
      checkpoints: [...checkpoints.filter(cp => cp.name !== name), checkpoint]
        .sort((left, right) => Number(left.name.slice(3)) - Number(right.name.slice(3))),
    } as Mission, loaded.version);
    return { name, version };
  }

  async openTestsRepair(slug: string, worktree: string, revision: string, failure: Extract<RetainedTestsFailure, { kind: 'ready' }>) {
    const { mission, version } = await this.load(slug);
    if (!mission.brief) { return []; }
    const { runId, failedGates } = failure;
    if (!runId || !revision || !worktree || failedGates.length === 0
      || new Set(failedGates.map(gate => gate.key)).size !== failedGates.length) {
      throw new Error('Test repair needs an identified failed run with distinct gates');
    }
    const checkpoints = [...mission.checkpoints];
    const refs = failedGates.map(({ key: gateKey, command }) => {
      const request = { slug, incidentId: runId, gateKey, command, attempt: 1,
        worktree, failureRevision: revision, failureEvidenceId: runId };
      const prior = priorRepairCheckpoint(checkpoints, request);
      assertRepairCheckpointOpenAuthority(mission, checkpoints, prior);
      if (prior) {
        if (!prior.repair?.testsAction || !sameFailureOccurrence(prior, request)) { throw new Error(`Conflicting test repair for ${gateKey}`); }
        return { name: prior.name, gateKey };
      }
      const name = nextRepairCheckpointName(checkpoints);
      const checkpoint = openRepairCheckpoint(mission, version, checkpoints, request, undefined, name);
      checkpoints.push({ ...checkpoint, repair: { ...checkpoint.repair!, testsAction: {} },
        nextActionText: 'Record the fix evidence and submit the repaired revision for verification.' });
      return { name, gateKey };
    });
    if (checkpoints.length !== mission.checkpoints.length) { await this._store.save({ ...mission, checkpoints }, version); }
    return refs;
  }

  async completeTestsRepair(slug: string, runId: string, revision: string,
    resume?: { sameReviewedChange?: ChangeIdentityPort['sameReviewedChange'] }): Promise<void> {
    const { mission, version } = await this.load(slug);
    if (!mission.brief) { return; }
    const incident = mission.checkpoints.filter(cp => cp.repair?.testsAction && cp.repair.incidentId === runId);
    // A gate already settled by an exact rerun still owns its original receipt.
    const repairs = incident.filter(cp => !cp.repair!.verified || cp.repair!.testsAction!.completedAt);
    if (!revision || !incident.length || repairs.some(cp => cp.repair!.occurrence?.failureRevision === revision)) {
      throw new Error(`Test repair ${runId} needs a committed repair revision`);
    }
    if (resume && pausedApprovedTestsRepair(mission, repairs, resume.sameReviewedChange)) { return; }
    const invalid = repairContractFailure(mission.checkpoints, mission.declaredGates, mission.successCriteria);
    if (invalid) { throw new Error(invalid); }
    for (const cp of repairs) {
      const previous = cp.repair!.testsAction!.repairedRevision;
      if (previous && previous !== revision) { throw new Error(`Test repair ${runId} already handed off ${previous}`); }
      if (!cp.recording || !cp.repair!.evidenceRecorded || !freshGoalCheckRows(cp.goalCheck).length) {
        throw new Error(`Record fix evidence for ${cp.name} before handing off test repair ${runId}`);
      }
    }
    if (repairs.every(cp => cp.repair!.testsAction!.repairedRevision === revision)) { return; }
    const completedAt = new Date().toISOString();
    const checkpoints = mission.checkpoints.map(cp => repairs.includes(cp) ? { ...cp,
      repair: { ...cp.repair!, testsAction: { ...cp.repair!.testsAction, completedAt, repairedRevision: revision, implementer: mission.assignee ?? undefined } } } : cp);
    await this._store.save({ ...mission, checkpoints }, version);
  }

  async recordedEvidence(request: OpenRepairCheckpoint) {
    const loaded = await this.load(request.slug);
    const prior = loaded.mission.brief ? priorRepairCheckpoint(loaded.mission.checkpoints, request) : undefined;
    // Blockers and changed authority stay with open(), which refuses them; nothing here widens that.
    if (!prior || loaded.mission.checkpoints.some(cp => cp.repair?.blocker) || !sameFailureOccurrence(prior, request)
      || !prior.recording || !prior.repair!.evidenceRecorded || !freshGoalCheckRows(prior.goalCheck).length
      || !sameRepairAuthority(prior.repair!.authorizedGates, loaded.mission.declaredGates ?? [])
      || !sameRepairAuthority(prior.repair!.authorizedCriteria, loaded.mission.successCriteria ?? [])) { return null; }
    return { name: prior.name, version: loaded.version };
  }

  async discardEvidence(slug: string, name: string, retained?: RetainedRepairCheckpoint): Promise<void> {
    const loaded = await this.load(slug);
    const checkpoint = loaded.mission.checkpoints.find(cp => cp.name === name);
    if (retained) { assertRetainedRepair(checkpoint, retained); }
    if (!checkpoint?.repair) { return; }
    const { recording: _recording, ...rest } = checkpoint;
    await this._store.save({ ...loaded.mission, checkpoints: loaded.mission.checkpoints.map(cp => cp.name === name
      ? { ...rest, repair: { ...checkpoint.repair!, evidenceRecorded: false, verified: false } } : cp) } as Mission, loaded.version);
  }

  async readBlocker(slug: string, name: string): Promise<InvalidContractBlocker | undefined> {
    const loaded = await this.load(slug);
    return loaded.mission.checkpoints.find(cp => cp.name === name)?.repair?.blocker;
  }

  async recordAttempt(slug: string, name: string, attempt: number): Promise<void> {
    const loaded = await this.load(slug);
    const checkpoint = loaded.mission.checkpoints.find(cp => cp.name === name);
    if (!checkpoint?.repair || checkpoint.repair.attempt !== attempt) {
      throw new Error(`Repair checkpoint ${name} does not own prepared attempt ${attempt}`);
    }
    if (checkpoint.repair.attemptsUsed === attempt) { return; }
    await this._store.save({ ...loaded.mission, checkpoints: loaded.mission.checkpoints.map(cp => cp.name === name
      ? { ...cp, repair: { ...checkpoint.repair!, attemptsUsed: attempt } }
      : cp) } as Mission, loaded.version);
  }

  /**
   * The operator resume write (TASK-2756).
   *
   * An explicit `px active` acknowledges a retained human-only contract stop:
   * the blocker moves to `acknowledgedBlocker` with its proposal, the
   * acknowledgment names its actor and time, and that checkpoint's repair
   * authorization is refreshed to the current recorded success criteria and
   * declared gates so the resumed work is authorized against the corrected
   * contract. It records no evidence, marks no criterion complete and leaves
   * `verified` as it was: clearing a stop is not a claim that the repair works.
   *
   * A Mission with no aggregate has no stop to clear, so it yields an empty
   * verdict instead of failing the invocation that asked.
   */
  async acknowledgeOperatorResume(request: MissionCommandRequest & { actor: string; occurredAt: string }): Promise<OperatorResumeVerdict> {
    if (!request.capabilities.has(RESUME_CAPABILITY)) { throw new Error(`${RESUME_CAPABILITY} capability is required to acknowledge a recorded execution stop`); }
    const loaded = await this._store.load(request.missionId);
    if (loaded.kind !== 'found') { return { cleared: [], refreshed: [], priorBlockers: [] }; }
    const gates = loaded.mission.declaredGates ?? [];
    const criteria = loaded.mission.successCriteria ?? [];
    const cleared: string[] = [];
    const refreshed: string[] = [];
    const priorBlockers: InvalidContractBlocker[] = [];
    const checkpoints = loaded.mission.checkpoints.map(checkpoint => {
      const repair = checkpoint.repair;
      // A settled repair is history: only an open one owes refreshed authorization.
      if (!repair || repair.verified) { return checkpoint; }
      const staleAuthorization = JSON.stringify(repair.authorizedGates) !== JSON.stringify(gates)
        || JSON.stringify(repair.authorizedCriteria) !== JSON.stringify(criteria);
      if (!repair.blocker && !staleAuthorization) { return checkpoint; }
      if (repair.blocker) {
        const { blocker, ...rest } = repair;
        cleared.push(checkpoint.name);
        priorBlockers.push(blocker);
        return { ...checkpoint, repair: { ...rest, acknowledgedBlocker: blocker, acknowledgedBy: request.actor, acknowledgedAt: request.occurredAt, authorizedGates: gates, authorizedCriteria: criteria } };
      }
      refreshed.push(checkpoint.name);
      return { ...checkpoint, repair: { ...repair, authorizedGates: gates, authorizedCriteria: criteria } };
    });
    if (cleared.length === 0 && refreshed.length === 0) { return { cleared, refreshed, priorBlockers }; }
    await this._store.save({ ...loaded.mission, checkpoints } as Mission, loaded.version);
    return { cleared, refreshed, priorBlockers };
  }

  /** Correct a false stop without manufacturing implementation or gate proof. */
  async correct(request: MissionCommandRequest & { name: string; operator: string; decision: string; evidence: string },
    references: CheckpointEvidenceReferences | undefined, occurredAt: string): Promise<ApplicationOutcome<{ version: number }>> {
    if (!request.capabilities.has('checkpoint:correct')) { return failure('capability', 'checkpoint:correct operator capability is required'); }
    const loaded = await loadForCommand<{ version: number }>(this._store, request);
    if (!isLoaded(loaded)) { return loaded; }
    const checkpoint = loaded.mission.checkpoints.find(cp => cp.name === request.name);
    if (!checkpoint?.repair) { return failure('validation', 'Correction requires a repair checkpoint'); }
    const repair = checkpoint.repair;
    const criteria = loaded.mission.successCriteria ?? [];
    const eligibilityFailure = legacyCriteriaReconciliationFailure(repair, loaded.mission.declaredGates ?? [], criteria);
    if (eligibilityFailure) { return failure('validation', eligibilityFailure); }
    if (![request.operator, request.decision, request.evidence].every(value => value?.trim())) {
      return failure('validation', 'Correction requires an explicit operator, decision and verifiable evidence');
    }
    const root = references?.rootFor(request.missionId);
    if (!references || !root) { return failure('unavailable', 'Correction evidence reference checkout is unavailable'); }
    const invalid = findUnverifiableRecordedRow(references.fileSystem, [{ criterion: request.decision, evidence: request.evidence }], root);
    if (invalid) { return failure('validation', invalid.message); }
    const corrected = repair.blocker
      ? correctRepairBlocker(checkpoint, request.operator, request.decision, request.evidence, occurredAt, loaded.version + 1, criteria)
      : { ...checkpoint, repair: { ...repair, authorizedCriteria: [...criteria],
        corrections: [...repair.corrections!, { blocker: repair.corrections!.at(-1)!.blocker, operator: request.operator,
          decision: request.decision, evidence: request.evidence, occurredAt, missionRevision: loaded.version + 1,
          authorizedCriteria: [...repair.authorizedCriteria], authorizedGates: [...repair.authorizedGates] }],
      } };
    try {
      const version = await this._store.save({ ...loaded.mission,
        checkpoints: loaded.mission.checkpoints.map(cp => cp === checkpoint ? corrected : cp) } as Mission, loaded.version);
      return completed({ version }, []);
    } catch (cause) { return writeFailure(cause); }
  }

  async prepareVerification(slug: string, name: string, { worktree, executionRevision, retained }: RepairVerificationScope) {
    const loaded = await this.load(slug);
    const checkpoint = loaded.mission.checkpoints.find(cp => cp.name === name);
    if (retained) { assertRetainedRepair(checkpoint, retained); }
    const own = checkpoint && repairOccurrence(checkpoint);
    if (!checkpoint?.repair || !own) { return undefined; }
    if (!executionRevision || own.worktree !== worktree) {
      if (retained) { throw new Error(`Cannot verify retained repair ${name} without its worktree and an execution revision`); }
      return undefined;
    }
    const contractFailure = repairContractFailure(loaded.mission.checkpoints, loaded.mission.declaredGates, loaded.mission.successCriteria);
    if (contractFailure) { throw new Error(contractFailure); }
    // Coverage is optional; missing evidence cannot consume a gate rerun or retry.
    // Certification still refuses success without fresh authorized evidence.
    if (!checkpoint.repair.evidenceRecorded || !freshGoalCheckRows(checkpoint.goalCheck).length || !checkpoint.recording) { return undefined; }
    return { missionId: slug, command: checkpoint.repair.command, worktree, executionRevision,
      executionMissionRevision: loaded.version,
      checkpointEvidenceRevision: checkpoint.recording.missionRevision,
      authorizedGates: [...checkpoint.repair.authorizedGates], authorizedCriteria: [...checkpoint.repair.authorizedCriteria],
      verifiedOccurrence: own,
      coveredOccurrences: effectiveRepairObligations(loaded.mission.checkpoints, loaded.mission.declaredGates, loaded.mission.successCriteria, worktree)
        .filter(cp => !checkpoint.repair!.testsAction && !cp.repair?.testsAction && cp.name !== name && cp.repair?.command === checkpoint.repair!.command
          && sameRepairAuthority(cp.repair.authorizedGates, checkpoint.repair!.authorizedGates)
          && sameRepairAuthority(cp.repair.authorizedCriteria, checkpoint.repair!.authorizedCriteria))
        .flatMap(cp => { const occurrence = repairOccurrence(cp); return occurrence?.worktree === worktree ? [occurrence] : []; }),
    };
  }

  async verify(slug: string, name: string, proof?: RepairVerificationProof): Promise<void> {
    const loaded = await this.load(slug);
    const checkpoint = loaded.mission.checkpoints.find(cp => cp.name === name);
    this.assertVerifiable(loaded.mission, checkpoint, name, proof);
    const exactSuccessCoverage = proof ? { ...proof.snapshot, producer: 'harness-exact-check' as const,
      verifiedMissionRevision: loaded.version + 1, execution: proof.execution } : undefined;
    await this._store.save({ ...loaded.mission, checkpoints: loaded.mission.checkpoints.map(cp => cp.name === name
      ? { ...cp, repair: { ...checkpoint.repair!, verified: true, ...(exactSuccessCoverage ? { exactSuccessCoverage } : {}) } } : cp) } as Mission, loaded.version);
  }

  /** One authorized gate rerun is one CAS write for its whole checkpoint collection. */
  async verifyAll(slug: string, checks: readonly CheckWithProof<RepairVerificationProof>[]): Promise<void> {
    await this.verifyCollection(slug, checks);
  }

  async verifyPolicyTests(slug: string, checks: readonly CheckWithProof<PolicyTestsRepairProof>[]): Promise<void> {
    await this.verifyCollection(slug, checks);
  }

  private async verifyCollection(slug: string, checks: readonly CheckWithProof<CheckpointProof>[]): Promise<void> {
    if (!checks.length || new Set(checks.map(check => check.name)).size !== checks.length) {
      throw new Error('Gate repair verification requires a non-empty collection of distinct checkpoints');
    }
    const loaded = await this.load(slug);
    const byName = new Map(checks.map(check => [check.name, check]));
    for (const check of checks) {
      this.assertVerifiable(loaded.mission, loaded.mission.checkpoints.find(cp => cp.name === check.name), check.name, check.proof);
    }
    await this._store.save({ ...loaded.mission, checkpoints: loaded.mission.checkpoints.map(cp => {
      const check = byName.get(cp.name);
      if (!check) { return cp; }
      return { ...cp, repair: { ...cp.repair!, verified: true, exactSuccessCoverage: {
        ...check.proof.snapshot, producer: 'harness-exact-check' as const,
        verifiedMissionRevision: loaded.version + 1, execution: check.proof.execution,
      } } };
    }) } as Mission, loaded.version);
  }

  private assertVerifiable(mission: Mission, checkpoint: CheckpointData | undefined, name: string, proof?: CheckpointProof): asserts checkpoint is CheckpointData {
    if (!checkpoint?.repair || checkpoint.repair.blocker || !checkpoint.repair.evidenceRecorded || !freshGoalCheckRows(checkpoint.goalCheck).length) {
      throw new Error(`Repair checkpoint ${name} needs fresh authorized evidence before repair success`);
    }
    if (JSON.stringify(checkpoint.repair.authorizedGates) !== JSON.stringify(mission.declaredGates ?? [])
      || JSON.stringify(checkpoint.repair.authorizedCriteria) !== JSON.stringify(mission.successCriteria ?? [])) {
      throw new Error('Authorized required checks changed during repair; unrelated success is not repair proof');
    }
    if (checkpoint.repair.testsAction && !proof) { throw new Error(`Test repair ${name} requires a passing gate-run receipt`); }
    if (proof) {
      if ('retained' in proof && proof.retained) { assertRetainedRepair(checkpoint, proof.retained); }
      this.assertCoverageProof(mission, checkpoint, proof);
    }
  }

  private assertCoverageProof(mission: Mission, checkpoint: CheckpointData, proof: CheckpointProof): void {
    const { snapshot, execution } = proof;
    const own = repairOccurrence(checkpoint);
    if (snapshot.missionId !== mission.id || proof.command !== checkpoint.repair!.command || proof.command !== snapshot.command
      || !snapshot.worktree || !snapshot.executionRevision || proof.revisionAfter !== snapshot.executionRevision
      || checkpoint.recording?.missionRevision !== snapshot.checkpointEvidenceRevision || !own
      || snapshot.worktree !== own.worktree || !sameRepairOccurrence(snapshot.verifiedOccurrence, own)
      || !this.verificationAuthorityUnchanged(mission, proof)
      || !validCheckpointExecution(execution, checkpoint)
      || !this.coveredOccurrencesUnchanged(mission, proof)) { throw new Error('Exact verification coverage authority, occurrence, revision or provenance changed'); }
  }

  private verificationAuthorityUnchanged(mission: Mission, { snapshot }: CheckpointProof): boolean {
    return sameRepairAuthority(snapshot.authorizedGates, mission.declaredGates ?? [])
      && sameRepairAuthority(snapshot.authorizedCriteria, mission.successCriteria ?? [])
      && !repairContractFailure(mission.checkpoints, mission.declaredGates, mission.successCriteria);
  }

  private coveredOccurrencesUnchanged(mission: Mission, { snapshot, execution }: CheckpointProof): boolean {
    if (execution.producer === 'policy-tests-gate-run') { return snapshot.coveredOccurrences.length === 0; }
    return !snapshot.coveredOccurrences.some(item => {
        const current = mission.checkpoints.find(cp => cp.name === item.checkpoint);
        const occurrence = current && repairOccurrence(current);
        return !occurrence || !sameRepairOccurrence(item, occurrence) || item.worktree !== snapshot.worktree
          || current!.repair!.command !== snapshot.command
          || !sameRepairAuthority(current!.repair!.authorizedGates, snapshot.authorizedGates)
          || !sameRepairAuthority(current!.repair!.authorizedCriteria, snapshot.authorizedCriteria);
      });
  }

  async report(request: MissionCommandRequest & { name: string; blocker: InvalidContractBlocker }): Promise<ApplicationOutcome<{ version: number }>> {
    if (!request.capabilities.has('checkpoint:record')) { return failure('capability', 'checkpoint:record capability is required'); }
    const loaded = await loadForCommand<{ version: number }>(this._store, request);
    if (!isLoaded(loaded)) { return loaded; }
    try {
      assertInvalidContractBlocker(request.blocker);
      const checkpoint = loaded.mission.checkpoints.find(cp => cp.name === request.name);
      if (!checkpoint?.repair) { throw new Error('Invalid-contract report requires a harness-created repair checkpoint'); }
      if (checkpoint.repair.command !== request.blocker.command) { throw new Error('Blocker command must equal the authorized required check'); }
      const version = await this._store.save({ ...loaded.mission, checkpoints: loaded.mission.checkpoints.map(cp => cp.name === request.name
        ? { ...cp, repair: { ...checkpoint.repair!, blocker: request.blocker, verified: false } } : cp) } as Mission, loaded.version);
      return completed({ version }, []);
    } catch (cause) { return writeFailure(cause); }
  }
}

function priorRepairCheckpoint(checkpoints: readonly CheckpointData[], request: OpenRepairCheckpoint): CheckpointData | undefined {
  const { retained } = request;
  if (retained) {
    const checkpoint = checkpoints.find(cp => cp.name === retained.name);
    assertRetainedRepair(checkpoint, retained);
    if (request.command !== retained.command || request.incidentId !== retained.incidentId || request.gateKey !== retained.gateKey
      || (retained.occurrence && !sameFailureOccurrence(checkpoint, request))) {
      throw new Error(`Retained failure does not match the selected occurrence of ${retained.name}`);
    }
    return checkpoint;
  }
  return checkpoints.find(cp => cp.repair?.incidentId === request.incidentId && cp.repair?.gateKey === request.gateKey);
}

function assertRetainedRepair(checkpoint: CheckpointData | undefined, retained: RetainedRepairCheckpoint): asserts checkpoint is CheckpointData {
  const repair = checkpoint?.repair;
  const expected = retained.occurrence;
  if (!checkpoint || !repair || checkpoint.name !== retained.name || repair.verified || repair.blocker
    || repair.incidentId !== retained.incidentId || repair.gateKey !== retained.gateKey || repair.command !== retained.command
    || (expected && (repair.occurrence?.openedMissionRevision !== expected.openedMissionRevision
      || !sameFailureOccurrence(checkpoint, { ...expected, command: retained.command })))) {
    throw new Error(`Selected retained repair ${retained.name} changed during recovery`);
  }
}

function assertRepairCheckpointOpenAuthority(mission: Mission, checkpoints: readonly CheckpointData[],
  prior: CheckpointData | undefined): void {
  if (checkpoints.some(cp => cp.repair?.blocker)) { throw new Error('Invalid locked contract awaits operator decision'); }
  const repair = prior?.repair;
  if (repair && (JSON.stringify(repair.authorizedGates) !== JSON.stringify(mission.declaredGates ?? [])
    || JSON.stringify(repair.authorizedCriteria) !== JSON.stringify(mission.successCriteria ?? []))) {
    throw new Error('Authorized required checks changed during repair; operator decision required');
  }
}

function nextRepairCheckpointName(checkpoints: readonly CheckpointData[]): string {
  const number = Math.max(0, ...checkpoints.map(cp => Number(cp.name.slice(3)))) + 1;
  return `CP-${number}`;
}

function openRepairCheckpoint(mission: Mission, version: number, checkpoints: readonly CheckpointData[],
  request: OpenRepairCheckpoint, prior: CheckpointData | undefined, name: string): CheckpointData {
  const { recording, occurrence } = reusableRepairHistory(prior, request);
  return {
    missionId: mission.id,
    name,
    firstLine: `Repair incident ${request.incidentId}${request.gateKey ? ` gate ${request.gateKey}` : ''}: ${request.command}`,
    // Reopening keeps its rows and provenance; a new incident carries accepted coverage.
    goalCheck: prior?.goalCheck ?? carriedGoalCheckRows(checkpoints),
    nextActionText: 'Record authorized repair evidence, complete remaining checkpoints and rerun the authorized required check.',
    // The identical occurrence keeps the evidence recorded for it; the exact verifier still owns certification.
    ...(recording ? { recording } : {}),
    repair: openRepairRow(request, mission, prior?.repair, occurrence ?? newFailureOccurrence(request, version + 1),
      Boolean(recording && prior?.repair?.evidenceRecorded)),
  };
}

function reusableRepairHistory(prior: CheckpointData | undefined, request: OpenRepairCheckpoint) {
  if (!prior?.repair || !sameFailureOccurrence(prior, request)) { return {}; }
  if (prior.repair.attempt === request.attempt) {
    return { occurrence: prior.repair.occurrence, recording: prior.recording };
  }
  // Retained review retries spend a new attempt on the selected failure occurrence.
  return request.retained ? { occurrence: prior.repair.occurrence } : {};
}

/** Same worktree, failure revision and failure evidence of an unsettled repair, whatever attempt it reached. */
function sameFailureOccurrence(prior: CheckpointData, request: Pick<OpenRepairCheckpoint, 'command' | 'worktree' | 'failureRevision' | 'failureEvidenceId'>): boolean {
  const repair = prior.repair;
  const own = repair?.occurrence;
  return Boolean(repair && own && !repair.verified && !repair.blocker && repair.command === request.command
    && request.worktree && request.failureRevision && request.failureEvidenceId
    && own.worktree === request.worktree && own.failureRevision === request.failureRevision
    && own.failureEvidenceId === request.failureEvidenceId);
}

function openRepairRow(request: OpenRepairCheckpoint, mission: Mission, prior: CheckpointData['repair'],
  occurrence: RepairOccurrence | undefined, evidenceRecorded: boolean): NonNullable<CheckpointData['repair']> {
  const priorUsed = prior?.attemptsUsed;
  const attemptsUsed = request.attempt === 1
    ? 0
    : typeof priorUsed === 'number' && Number.isInteger(priorUsed) && priorUsed >= 0 ? priorUsed : 0;
  return {
    ...prior, incidentId: request.incidentId, ...(request.gateKey ? { gateKey: request.gateKey } : {}),
    command: request.command,
    authorizedGates: mission.declaredGates ?? [], authorizedCriteria: mission.successCriteria ?? [],
    attempt: request.attempt, attemptsUsed, evidenceRecorded, verified: false,
    ...(request.maxAttempts === undefined ? {} : { maxAttempts: request.maxAttempts }),
    occurrence,
  };
}

export function repairContractFailure(checkpoints: readonly CheckpointData[], gates?: readonly string[], criteria?: readonly string[]): string | null {
  const blocked = checkpoints.find(cp => cp.repair?.blocker);
  if (blocked) { return `Invalid locked contract requires human review: ${JSON.stringify(blocked.repair!.blocker)}`; }
  const obligations = effectiveRepairObligations(checkpoints, gates, criteria);
  if (gates && obligations.some(cp => JSON.stringify(cp.repair!.authorizedGates) !== JSON.stringify(gates))) {
    return "Authorized required checks changed during repair; operator decision required before review preparation.";
  }
  if (criteria && obligations.some(cp => JSON.stringify(cp.repair!.authorizedCriteria) !== JSON.stringify(criteria))) {
    return "Authorized success criteria changed during repair; operator decision required before review preparation.";
  }
  return null;
}

export function repairCheckpointFailure(checkpoints: readonly CheckpointData[], gates?: readonly string[], criteria?: readonly string[]): string | null {
  const contractFailure = repairContractFailure(checkpoints, gates, criteria);
  if (contractFailure) { return contractFailure; }
  const missing = missingCheckpointEvidence(checkpoints, gates, criteria);
  return missing.length ? `Planned checkpoint evidence is missing before review preparation: ${missing.map(cp => cp.name).join(', ')}. Record fresh evidence with px checkpoint record before review preparation.` : null;
}

/** Retained direct correction authority permits criteria reconciliation, never gate drift. */
function legacyCriteriaReconciliationFailure(repair: NonNullable<CheckpointData['repair']>, gates: readonly string[], criteria: readonly string[]): string | null {
  if (repair.blocker) { return null; } // Preserve the existing unresolved-blocker correction contract.
  const prior = repair.corrections?.at(-1);
  if (!prior || ![prior.operator, prior.decision, prior.evidence, prior.occurredAt].every(value => value?.trim())
    || !Number.isInteger(prior.missionRevision) || prior.missionRevision < 1) {
    return 'Criteria reconciliation requires retained operator correction authority';
  }
  if (!sameRepairAuthority(repair.authorizedGates, gates)) {
    return 'Criteria reconciliation cannot authorize changed required gates';
  }
  if (sameRepairAuthority(repair.authorizedCriteria, criteria)) { return 'Repair criteria authority is already current'; }
  return null;
}

/** Shared durable correction fact for a dedicated correction or combined forced evidence write. */
export function correctRepairBlocker(checkpoint: CheckpointData, operator: string, decision: string, evidence: string,
  occurredAt: string, missionRevision: number, currentCriteria: readonly string[]): CheckpointData {
  const { blocker, ...repair } = checkpoint.repair!;
  if (!blocker) { throw new Error('Correction requires an unresolved repair blocker'); }
  return { ...checkpoint, repair: { ...repair, authorizedCriteria: [...currentCriteria],
    acknowledgedBlocker: blocker, acknowledgedBy: operator, acknowledgedAt: occurredAt,
    corrections: [...(repair.corrections ?? []), { blocker, operator, decision, evidence, occurredAt, missionRevision,
      authorizedCriteria: [...repair.authorizedCriteria], authorizedGates: [...repair.authorizedGates] }],
  } };
}

function newFailureOccurrence(request: OpenRepairCheckpoint, openedMissionRevision: number) {
  if (!request.worktree || !request.failureRevision || !request.failureEvidenceId) { return undefined; }
  return { openedMissionRevision, worktree: request.worktree, failureRevision: request.failureRevision, failureEvidenceId: request.failureEvidenceId };
}
