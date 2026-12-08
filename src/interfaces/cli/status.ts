import * as fmt from '../../application/presentation/cli-format.js';
import type { StatusResult } from '../../application/status-command-use-case.js';
import type { StatusMissionData, StatusPrInfo } from '../../application/ports/cli-workflows.js';
import { describeCoordinatorEvidence, describeMissionWork } from '../../application/projections/mission-activity.js';
import { describeReviewRecovery } from '../../application/review-recovery.js';
import { staleApprovalSentence } from '../../domain/approval-coverage.js';
import { integrationRepairSummary } from '../../application/integration-repair-review.js';

/** Parse public CLI flags for the status command. */
export interface StatusCliRequest {
  /** Explicit slug argument, or undefined for inferred slug. */
  readonly explicitSlug?: string;
  /** Emit the mission's recorded state as JSON instead of the human render. */
  readonly json: boolean;
}

/** Parse status CLI args without consulting filesystem or adapter state. */
export function parseStatusCliRequest(args: string[]): StatusCliRequest {
  const positional: string[] = [];
  let json = false;
  for (const arg of args) {
    if (arg === '--json') { json = true; continue; }
    if (arg.startsWith('--')) {
      throw new Error(`Unknown status option: ${arg}`);
    }
    positional.push(arg);
  }
  return { explicitSlug: positional[0], json };
}

/**
 * The machine-readable projection agents consume. Only recorded Mission state
 * appears here: the operator/environment sections of the human render (agent
 * matrix, stale worktrees, commit list) are deliberately excluded, so an agent
 * parsing this never depends on the machine it runs on.
 */
export function statusJson(result: StatusResult): string {
  const md = result.missionData;
  return JSON.stringify({
    ...statusIdentityJson(result),
    classification: md?.classification ?? null,
    externalTaskRef: md?.externalTaskRef ?? null,
    ...statusLegacyJson(result),
    ...statusContractJson(result),
    ...statusPlanJson(result),
    ...statusCheckpointJson(result),
    ...statusReviewJson(result),
    pullRequest: result.prInfo ?? null
  }, null, 2);
}

function statusIdentityJson(result: StatusResult) {
  const md = result.missionData;
  return {
    slug: result.slug,
    title: md?.title ?? null,
    branch: result.branch,
    missionStatus: md?.missionStatus ?? md?.backlogStatus ?? null,
    backlogStatus: md?.backlogStatus ?? null,
    closedAt: md?.closedAt ?? null,
    assignee: md?.assignee ?? null
  };
}

function statusLegacyJson(result: StatusResult) {
  const md = result.missionData;
  return {
    legacyTaskContent: md?.legacyTaskContent ?? null,
    legacyTaskError: md?.legacyTaskError ?? null,
    legacyMissionContent: md?.legacyMissionContent ?? null,
    legacyMissionError: md?.legacyMissionError ?? null,
    legacyReviewStateContent: md?.legacyReviewStateContent ?? null,
    legacyReviewStateError: md?.legacyReviewStateError ?? null
  };
}

function statusContractJson(result: StatusResult) {
  const md = result.missionData;
  return {
    version: md?.version ?? null,
    brief: md?.brief ?? null,
    description: md?.description ?? null,
    declaredGates: md?.declaredGates ?? [],
    successCriteria: md?.successCriteria ?? [],
    successCriterionIds: md?.successCriterionIds ?? []
  };
}

function statusPlanJson(result: StatusResult) {
  const md = result.missionData;
  if (!md) {
    return {
      completedSuccessCriteria: [], dependencies: [], wave: null, largeMissionRiskException: null,
      checkpoints: [], predictedNelBucket: null, reproductionTest: null, defectProvenance: null
    };
  }
  return {
    completedSuccessCriteria: md.completedSuccessCriteria ?? [],
    dependencies: md.dependencies ?? [],
    wave: md.wave ?? null,
    largeMissionRiskException: md.largeMissionRiskException ?? null,
    checkpoints: md.checkpoints ?? [],
    predictedNelBucket: md.predictedNelBucket ?? null,
    reproductionTest: md.reproductionTest ?? null,
    defectProvenance: md.defectProvenance ?? null
  };
}

function statusCheckpointJson(result: StatusResult) {
  const md = result.missionData;
  return {
    latestCheckpoint: md?.checkpoint
      ? { name: md.checkpoint, description: md.checkpointDescription ?? null, goalCheck: md.goalCheck ?? [], nextAction: md.nextAction ?? null }
      : null
  };
}

function statusReviewJson(result: StatusResult) {
  const md = result.missionData;
  return {
    humanReviewDue: statusHumanReviewDue(md),
    ...(md?.workflowNextAction ? { workflowNextAction: md.workflowNextAction } : {}),
    ...(md?.reviewRecovery && !md.reviewPhase ? { workflowRecovery: md.reviewRecovery } : {}),
    review: md?.reviewPhase ? statusReviewRoundJson(md) : null,
  };
}

function statusReviewRoundJson(md: StatusMissionData) {
  return {
    round: md.reviewRound ?? 1,
    phase: md.reviewPhase,
    liveness: md.reviewLiveness ?? null,
    recovery: md.reviewRecovery ?? null,
    disposition: md.reviewDisposition ?? null,
    approvalOwed: md.approvalOwed ?? false,
    sameAgentReview: md.sameAgentReview ?? false,
    awaitingApprovals: md.awaitingApprovals ?? 0,
    progress: md.reviewProgress ?? null,
    approvalCoverage: md.approvalCoverage ?? null,
    integrationRepair: md.integrationRepair ?? null,
    publicationGaps: md.reviewPublicationGaps ?? [],
    history: md.reviewHistory,
  };
}
function statusHumanReviewDue(data: StatusMissionData | null) { return data?.humanReviewDue ?? null; }

/** Render the complete status output from a StatusResult. */
/** `n unmerged file(s)` plus one line per file, under a caller-supplied heading. */
function logRebaseFiles(heading: string, rebaseInfo: { detached: boolean; unmergedFiles: readonly string[] }, log: (_msg: string) => void): void {
  const detachedText = rebaseInfo.detached ? 'detached HEAD, ' : '';
  log(`${heading}: ${detachedText}${rebaseInfo.unmergedFiles.length} unmerged file(s)`);
  for (const file of rebaseInfo.unmergedFiles) { log(`  - ${file}`); }
}

/** Every settled round, so a verdict survives a reviewer reroute. */
function logProviderObservation(missionData: StatusMissionData, log: (_msg: string) => void): void {
  const observation = missionData.providerObservation;
  if (observation && observation.limitations.length > 0) {
    log(`Provider observation at ${observation.observedAt}: ${observation.limitations.join('; ')}`);
  }
}

function logReviewRounds(missionData: StatusMissionData, log: (_msg: string) => void): void {
  // What failed at integration last time, read from the Mission record rather
  // than the board card, so it shows whenever the repair is recorded.
  const repair = missionData.integrationRepair ? integrationRepairSummary(missionData.integrationRepair) : null;
  if (!missionData.reviewPhase) { log('Review: not started'); if (repair) { log(repair); } return; }
  log(`Review: round ${missionData.reviewRound ?? 1}, phase ${missionData.reviewPhase}, disposition ${missionData.reviewDisposition ?? 'none'}`);
  logReviewPublicationGaps(missionData, log);
  if (missionData.sameAgentReview) {
    log('Optional human inspection: the same agent reviewed in a fresh context; approve in Forgejo or run px integrate when satisfied.');
  }
  if ((missionData.awaitingApprovals ?? 0) > 0) {
    log(`Outstanding reviewer approvals: ${missionData.awaitingApprovals} required before integration.`);
  }
  logReviewProgress(missionData, log);
  if (repair) { log(repair); }
  const coverage = missionData.approvalCoverage;
  if (coverage?.kind === 'stale') {
    log(`Approval no longer covers the branch: ${staleApprovalSentence(coverage)}`);
  } else if (coverage?.kind === 'unverifiable') {
    log(`Approval coverage unknown: ${coverage.reason}.`);
  }
  for (const round of missionData.reviewHistory) { logReviewRound(round, log); }
}

function logReviewProgress(missionData: StatusMissionData, log: (_msg: string) => void): void {
  const progress = missionData.reviewProgress;
  if (!progress) { return; }
  log(`Review progress: round ${progress.round}, revision ${progress.revision}`);
  log(`  Selected reviewers: ${progress.selected.join(', ')}; independent available: ${progress.independentAvailable}; required agent approvals: ${progress.requiredApprovals}`);
  if (progress.classifierContribution) { log(`  Jev contribution: ${progress.classifierContribution.source.decisionId}; replaces ${progress.classifierContribution.replacedReviewer}; exact revision ${progress.classifierContribution.source.candidateRevision}`); }
  for (const reviewer of progress.reviewers) {
    const outcome = reviewer.outcome ? `; outcome ${reviewer.outcome}` : '';
    const status = reviewer.status === null ? '' : `; exit ${reviewer.status}`;
    log(`  ${reviewer.reviewerLabel} [${reviewer.runLabel}]: ${reviewer.state}${outcome}${status}`);
  }
  if (progress.degradedReason) { log(`  Degraded review: ${progress.degradedReason}`); }
  for (const blocker of progress.blockers) { log(`  Blocker: ${blocker}`); }
  log(`  Next action: ${progress.nextAction.replace(/^Run /, '')}`);
}
function logReviewPublicationGaps(missionData: StatusMissionData, log: (_msg: string) => void): void {
  for (const gap of missionData.reviewPublicationGaps ?? []) {
    const error = gap.error ? ` (${gap.error})` : '';
    log(`  Provider publication ${gap.status}: ${gap.eventType}, round ${gap.round}, actor ${gap.actor}, revision ${gap.revision}${error}`);
  }
}

function logReviewRound(round: StatusMissionData['reviewHistory'][number], log: (_msg: string) => void): void {
  log(`  Round ${round.number} [${round.reviewer} -> ${round.implementer}]: ${round.disposition ?? 'pending'}`);
  log(`    start revision: ${round.startRevision ?? 'unknown'}; decided revision: ${round.decidedRevision ?? 'unknown'}`);
  if (round.comment) { log(`    comment: ${round.comment}`); }
  if (round.revocation) { log(`    revoked by ${round.revocation.by}: ${round.revocation.reason} (${round.revocation.at})`); }
  for (const entry of round.priorSupersessions ?? []) { log(`    prior supersession ${entry.revision} (${entry.by}, ${entry.at})`); }
  if (round.supersession) { log(`    superseded by revision ${round.supersession.revision} (${round.supersession.by}, ${round.supersession.at})`); }
  for (const summary of round.findingSummaries) { log(`    finding: ${summary}`); }
  for (const fix of round.fixes) { log(`    fixed: ${fix}`); }
  for (const pushback of round.pushbacks) { log(`    pushback: ${pushback}`); }
}

function logDescription(description: string | null | undefined, log: (_msg: string) => void): void {
  if (description) { log(`Description: ${description}`); }
}

/**
 * The recorded brief and declared gates, so an agent never opens a mission
 * document to learn what the mission is for or what verifies it.
 */
function logBriefAndGates(missionData: StatusMissionData, log: (_msg: string) => void, slug: string): void {
  logBrief(missionData, log);
  logCriteria(missionData, log);
  logDependenciesAndWave(missionData, log, slug);
  logCheckpointPlan(missionData, log);
  logGatesAndLargeReadiness(missionData, log);
  if (missionData.reproductionTest) { log(`Reproduction test: ${missionData.reproductionTest}`); }
  logDefectProvenance(missionData, log);
}

function logBrief(missionData: StatusMissionData, log: (_msg: string) => void): void {
  const brief = missionData.brief;
  if (brief) {
    log(`Goal: ${brief.goal}`);
    log(`Why: ${brief.why}`);
    if (brief.scope) { log(`Scope: ${brief.scope}`); }
    if (brief.outOfScope.length > 0) { log(`Out of scope: ${brief.outOfScope.join('; ')}`); }
  } else {
    log('Brief: none recorded');
    logDescription(missionData.description, log);
  }
}

function logCriteria(missionData: StatusMissionData, log: (_msg: string) => void): void {
  const criteria = missionData.successCriteria ?? [];
  if (criteria.length > 0) {
    log('Success criteria:');
    const done = new Set(missionData.completedSuccessCriteria ?? []);
    for (const [index, criterion] of criteria.entries()) { log(`  ${index + 1}. [${done.has(index) ? 'X' : ' '}] ${criterion}`); }
  } else {
    log('Success criteria: none');
  }
}

function logDependenciesAndWave(missionData: StatusMissionData, log: (_msg: string) => void, slug: string): void {
  const dependencies = missionData.dependencies ?? [];
  log(dependencies.length > 0 ? `Depends on: ${dependencies.join(', ')}` : 'Depends on: nothing recorded');
  if (missionData.wave?.role === 'parent') {
    log('Mission wave: non-executable parent');
    for (const child of missionData.wave.children ?? []) {
      const prerequisites = child.dependencies.length ? `depends on: ${child.dependencies.join(', ')}` : 'no prerequisites';
      log(`  - ${child.id} (${prerequisites}; draft with: px draft ${child.id})`);
    }
  } else if (missionData.wave?.role === 'child') {
    log(`Mission wave child of: ${missionData.wave.parentId}; draft entry: px draft ${slug}`);
  }
}

function logGatesAndLargeReadiness(missionData: StatusMissionData, log: (_msg: string) => void): void {
  const gates = missionData.declaredGates ?? [];
  log(gates.length > 0 ? `Declared gates: ${gates.join('; ')}` : 'Declared gates: none');
  if (missionData.predictedNelBucket) { log(`Predicted NEL bucket: ${missionData.predictedNelBucket}`); }
  if (missionData.largeMissionRiskException) {
    const decision = missionData.largeMissionRiskException;
    log(`Large-mission risk exception: approved by ${decision.approvedBy} at ${decision.approvedAt}; ${decision.rationale}`);
  } else if (missionData.predictedNelBucket === 'Large' && missionData.wave?.role !== 'parent'
    && ['backlog', 'refined'].includes(missionData.missionStatus ?? missionData.backlogStatus)) {
    log('Large-mission readiness: BLOCKED — convert to a Mission wave or record an operator-approved risk exception');
  }
}

function logDefectProvenance(missionData: StatusMissionData, log: (_msg: string) => void): void {
  const provenance = missionData.defectProvenance;
  if (!provenance) { return; }
  log('Defect provenance:');
  log(`  Root cause: ${provenance.rootCauseSummary}`);
  log(`  Investigation evidence: ${provenance.investigationEvidence}`);
  const origin = provenance.attribution.kind === 'originating-mission' ? ` (${provenance.attribution.missionId})` : '';
  log(`  Attribution: ${provenance.attribution.kind}${origin}`);
}

function logCheckpointPlan(missionData: StatusMissionData, log: (_msg: string) => void): void {
  const checkpoints = missionData.checkpoints ?? [];
  if (checkpoints.length > 0) {
    log('Checkpoints:');
    for (const checkpoint of checkpoints) {
      log(`  ${checkpoint.recorded ? '[x]' : '[ ]'} ${checkpoint.name}: ${checkpoint.description}`.trimEnd());
      if (checkpoint.repair) {
        log(`      Repair incident: ${checkpoint.repair.incidentId}${checkpoint.repair.gateKey ? `; gate ${checkpoint.repair.gateKey}` : ''}; attempt ${checkpoint.repair.attempt}; harness verified: ${checkpoint.repair.verified}`);
        if (checkpoint.repair.acknowledgedBlocker) {
          log(`      Prior stop acknowledged by ${checkpoint.repair.acknowledgedBy} at ${checkpoint.repair.acknowledgedAt}: ${JSON.stringify(checkpoint.repair.acknowledgedBlocker)}`);
        }
        if (checkpoint.repair.blocker) { log(`      Blocked: ${checkpoint.repair.blocker.diagnostic}; Human review required: ${JSON.stringify(checkpoint.repair.blocker)}`); }
      }
      for (const row of checkpoint.goalCheck) {
        log(`      Goal Check: ${row.criterion}${row.carriedFrom ? ` (carried from ${row.carriedFrom})` : ''}`);
        log(`        Evidence: ${row.evidence}`);
      }
    }
  }
}

function logMissionData(missionData: StatusMissionData | null, log: (_msg: string) => void, slug: string): void {
  if (!missionData) {
    log('Mission status: unknown (projection unavailable)');
    log('Last checkpoint: none');
    return;
  }
  if (missionData.title) { log(`Title: ${missionData.title}`); }
  log(`Mission status: ${missionData.missionStatus ?? missionData.backlogStatus}`);
  logCloseoutStatus(missionData, log);
  log(`Assignee: ${missionData.assignee ?? 'none'}`);
  log(`Classification: ${missionData.classification ?? 'unset'}`);
  logMissionSources(missionData, log);
  // The same two facts the TUI agent strip renders, from the same projection:
  // authoritative work first, then the recovery-only evidence that a `px`
  // coordinator process exists. Keeping them on separate lines is deliberate —
  // a live coordinator is not a running agent.
  if (missionData.activity) {
    log(`Mission work: ${describeMissionWork(missionData.activity.work)}`);
    log(`Coordinator evidence: ${describeCoordinatorEvidence(missionData.activity.coordinator)}`);
  }
  logProviderObservation(missionData, log);
  logHumanReviewDue(missionData, log);
  if (missionData.gateNote) { log(`Integration gate: passed (${missionData.gateNote})`); }
  logBriefAndGates(missionData, log, slug);
  if (missionData.version !== null && missionData.version !== undefined) {
    log(`Version: ${missionData.version} (diagnostic only; writes resolve it automatically, or pass --expected-version to pin it)`);
  }
  logLastCheckpoint(missionData, log);
  logReviewRounds(missionData, log);
  logVerificationHistory(missionData.verificationHistory, log);
  logReviewLiveness(slug, missionData, log);
}

function logLastCheckpoint(missionData: StatusMissionData, log: (_msg: string) => void): void {
  if (!missionData.checkpoint) { log('Last checkpoint: none'); return; }
  log(`Last checkpoint: ${missionData.checkpoint}${missionData.checkpointDescription ? ` - ${missionData.checkpointDescription}` : ''}`);
  for (const row of missionData.goalCheck ?? []) { log(`  ${row.criterion}${row.carriedFrom ? ` (carried from ${row.carriedFrom})` : ''}: ${row.evidence}`); }
  if (missionData.nextAction) {
    const label = missionData.reviewProgress || missionData.reviewRecovery ? 'Recorded checkpoint note' : 'Next action';
    log(`  ${label}: ${missionData.nextAction}`);
  }
}
function logHumanReviewDue(missionData: StatusMissionData, log: (_msg: string) => void): void {
  if (missionData.humanReviewDue) { log(`Human review due: ${missionData.humanReviewDue.detail} (${missionData.humanReviewDue.reason})`); }
}
function logVerificationHistory(history: StatusMissionData['verificationHistory'], log: (_msg: string) => void): void {
  if (!history) { return; }
  if ('fallback' in history) { log(`Verification policy history: fixed policy (${history.fallback})`); return; }
  log(`Verification policy history: ${history.entries.length} entries; integration tests ${history.tests === 'unobserved' ? 'unobserved (no current gate run and receipt; not a pass)' : history.tests === 'not-current' ? 'not current (evidence does not cover the current verification inputs)' : history.tests}`);
  history.entries.forEach((entry, index) => log(`  ${index + 1}. ${entry.kind === 'unmodelled-change' ? entry.kind
    : `${entry.check} ${entry.kind}${entry.kind === 'verdict' ? ` ${entry.passed ? 'passed' : 'failed'}` : ''}`}`));
}

function logReviewLiveness(_slug: string, data: StatusMissionData, log: (_msg: string) => void): void {
  if (data.reviewRecovery) { log(describeReviewRecovery(data.reviewRecovery)); }
  else if (data.workflowNextAction) { log(`Workflow next action: ${data.workflowNextAction}`); }
}

function logCloseoutStatus(missionData: StatusMissionData, log: (_msg: string) => void): void {
  if (missionData.closedAt) { log(`Closed at: ${missionData.closedAt}`); }
  else if (missionData.missionStatus === 'done') {
    log('Closeout: pending; resume with px integrate <slug> --recover-landed');
  }
}

function logMissionSources(missionData: StatusMissionData, log: (_msg: string) => void): void {
  if (missionData.externalTaskRef) {
    const ref = missionData.externalTaskRef;
    log(`External task: ${ref.source}:${ref.id}${ref.url ? ` (${ref.url})` : ''}`);
  }
  if (missionData.legacyTaskContent) { log(`Legacy task content (pinned Git artifact):\n${missionData.legacyTaskContent}`); }
  if (missionData.legacyTaskError) { log(`Legacy task content unavailable: ${missionData.legacyTaskError}`); }
  if (missionData.legacyMissionContent) { log(`Historical mission document (committed archive):\n${missionData.legacyMissionContent}`); }
  if (missionData.legacyMissionError) { log(`Historical mission document unavailable: ${missionData.legacyMissionError}`); }
  if (missionData.legacyReviewStateContent) { log(`Historical review snapshot (committed archive):\n${missionData.legacyReviewStateContent}`); }
  if (missionData.legacyReviewStateError) { log(`Historical review snapshot unavailable: ${missionData.legacyReviewStateError}`); }
}

function logPrInfo(prInfo: StatusPrInfo | null, log: (_msg: string) => void): void {
  if (!prInfo) { return; }
  if (prInfo.exists && prInfo.number !== undefined && prInfo.state) {
    log(`Forgejo PR: #${prInfo.number} (${prInfo.state})`);
    return;
  }
  log(prInfo.raw ? `Forgejo PR: unavailable (${prInfo.raw})` : 'Forgejo PR: none');
}

function logStaleWorktrees(result: StatusResult, log: (_msg: string) => void): void {
  for (const entry of result.staleWorktrees) {
    log(`${entry.uncertainty ? 'Worktree state uncertain' : 'Stale worktree'}: ${fmt.path(entry.path)} (Mission: ${entry.taskStatus})`);
    const rebaseInfo = result.staleWorktreeRebase[entry.path];
    if (rebaseInfo?.inProgress) {
      const branchName = entry.branch ? entry.branch.replace(/^refs\/heads\//, '') : '(detached HEAD)';
      logRebaseFiles(`Rebase in progress on ${branchName}`, rebaseInfo, log);
    }
    if (entry.uncertainty) { log(`  Uncertain: ${entry.uncertainty}; no cleanup advised.`); }
    if (entry.cleanupCommand) { log(`  Cleanup: ${fmt.command(entry.cleanupCommand)}`); }
  }
}

function describeBlock(block: NonNullable<StatusResult['agents']>[number]['block']): string {
  if (block.kind === 'none') { return 'available'; }
  const reason = block.reason ? ` (${block.reason})` : '';
  return block.kind === 'until' ? `blocked until ${new Date(block.untilMs).toISOString()}${reason}` : `blocked${reason}`;
}

function logAgents(result: StatusResult, log: (_msg: string) => void): void {
  if (result.agents === null) {
    log('Agents: unknown (operator database unavailable)');
    return;
  }
  log('Agents:');
  for (const entry of result.agents) {
    const route = entry.blockRoute ? ` (${entry.blockRoute.provider}/${entry.blockRoute.model})` : '';
    log(`  ${fmt.agent(entry.agent)}${route}: ${describeBlock(entry.block)}`);
  }
  if (result.agentOverride) { log(`  (WORKFLOW_AGENT override: ${fmt.agent(result.agentOverride)})`); }
}

export function renderStatus(result: StatusResult, log: (_msg: string) => void): void {
  log(fmt.bold('--- Mission Status ---'));
  log(`Branch: ${fmt.branch(result.branch)}`);
  log(`Worktree: ${fmt.path(result.worktree)}`);

  // Rebase diagnostics for current worktree. This heading always says "detached
  // HEAD" because the branch only renders when the rebase is detached.
  if (result.rebaseInfo?.inProgress && result.rebaseInfo.detached) {
    logRebaseFiles('Detached HEAD: rebase in progress', result.rebaseInfo, log);
  }

  if (result.slug) {
    logMissionData(result.missionData, log, result.slug!);
    logPrInfo(result.prInfo, log);
  }

  logStaleWorktrees(result, log);
  logAgents(result, log);

  log('Last 3 commits:');
  for (const c of result.lastThreeCommits) { log(`  - ${c}`); }

  log(`Uncommitted files: ${result.uncommittedCount}`);
  log(fmt.bold('----------------------'));
}

/** Map a parse error to the status CLI's established diagnostic format. */
function formatParseError(error: Error): string {
  return fmt.status('FAIL', error.message);
}

export interface StatusCommandOptions {
  readonly exitFn?: (_code?: number) => void;
  readonly logFn?: (_msg: string) => void;
  readonly errorFn?: (_msg: string) => void;
}

/** Create the status CLI command that delegates to the use case. */
export function createStatusCommand(useCase: { execute: (_rootDir: string, _slug?: string | null) => Promise<StatusResult> }) {
  return async (args: string[], options: StatusCommandOptions = {}) => {
    const errorFn = options.errorFn || fmt.log.plainError;
    const exitFn = options.exitFn || process.exit;
    const logFn = options.logFn || fmt.log.plain;

    let explicitSlug: string | undefined;
    let json = false;
    try {
      const request = parseStatusCliRequest(args);
      explicitSlug = request.explicitSlug;
      json = request.json;
    } catch (error) {
      errorFn(formatParseError(error as Error));
      exitFn(1);
      return;
    }

    const result = await useCase.execute(process.cwd(), explicitSlug ?? null);
    if (json) { logFn(statusJson(result)); } else { renderStatus(result, logFn); }
    exitFn(0);
  };
}
