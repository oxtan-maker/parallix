import { createGitChangeIdentity } from '../git/change-identity.js';
import { failureReason, type FailureReason } from '../../domain/failure-reason.js';
import type { ReviewPhase } from '../../domain/review-phase-policy.js';
import type { postComment, getComments } from './review-adapter.js';
import * as fmt from '../../application/presentation/cli-format.js';
import { readReviewState, writeReviewState } from './review-state.js';
import type { MissionStore } from '../../application/domain-ports.js';
import { currentReviewRound, isPausedImplementerDisposition, parseResolutionDispositions, type ReviewItemDisposition } from '../../domain/review.js';
import { missionId } from '../../domain/mission.js';
import type { ImplementerArtifactFacts, SelectedRepairResponse } from '../../application/ports/review-round.js';
import { createEvent, consumeHumanNotes, VALID_EVENT_TYPES, CreateEventParams, CreateEventOptions, CreateEventResult } from './review-events.js';
import { recordImplementerResolution } from './review-round.js';
import { type ReviewStateReader, reviewArtifactPath, staleReviewWrite, renderResolution, resolveArtifactRead, resolveArtifactDir, readArtifactFile, deleteArtifactFile, normalizeDisposition, headRevision } from './review-artifact-files.js';
import { postWorkflowComment } from './review-workflow-posting.js';
import type { ParallixConfiguration } from '../../application/ports/configuration.js';
import { resolveProviderEnabled, type RepoEventFn } from './review-reviewer-artifacts.js';
import type { LiveMissionExecutionContext } from '../../application/ports/mission-execution-context.js';
import { reviewPublicationReference, type ReviewEventDraft } from './review-publication.js';
import { artifactPublicationRevision } from './review-artifact-publication.js';
import { inProcessResponseId, consumeSelectedSubmission, submitSelectedResolution, type SubmittedResolution,
  type ImplementerResolutionOutput } from './selected-review-response.js';

type ImplementerArtifactOptions = {
  executionContext: LiveMissionExecutionContext;
  log?: (_msg: string) => void;
  error?: (_msg: string) => void;
  readArtifactFn?: typeof readArtifactFile;
  deleteArtifactFn?: typeof deleteArtifactFile;
  tmpDir?: string | null;
  providerEnabled?: boolean | null;
  forgejoEnabled?: boolean | null;
  readTokenFn?: (_user: string, _opts?: Record<string, unknown>) => string | null;
  getCommentsFn?: typeof getComments;
  postCommentFn?: typeof postComment;
  buildMetadataFooterFn?: (_s: string, _r?: string) => string | Promise<string>;
  createEventFn?: (_s: string, _t: string, _p: CreateEventParams, _o: CreateEventOptions) => CreateEventResult | Promise<CreateEventResult>;
  readReviewStateFn?: ReviewStateReader;
  writeReviewStateFn?: typeof writeReviewState;
  currentState?: { metadata?: Record<string, unknown> } | null;
  missionStore?: MissionStore | null;
  recordImplementerResolutionFn?: typeof recordImplementerResolution;
  headRevisionFn?: (_worktree: string) => string;
  /**
   * Typed inbound transport (`px resolve`). Same rule as the reviewer side: the
   * dispositions reach the domain typed, and the round-summary Markdown is
   * rendered here for the event body rather than parsed back out of it.
   */
  output?: ImplementerResolutionOutput;
  /** Mission version the caller read; threaded to the recorder so a stale resolution fails closed. */
  expectedVersion?: number;
  configuration?: ParallixConfiguration;
  selectedResponse?: SelectedRepairResponse;
};

function rejectResponse(diagnostic: string): ImplementerArtifactFailure {
  return { consumed: true, ok: false, diagnostic };
}

function checkFindingAnswers(output: ImplementerResolutionOutput, findings: readonly string[],
  tests: 'none' | 'pending' | 'required' = 'none') {
  const answers = new Map(output.items.map(item => [String(item.findingId).toUpperCase(), item.kind]));
  if (answers.size !== output.items.length) { return rejectResponse('Submit exactly one resolution per finding.'); }
  const missing = [...new Set(findings)].filter(id => !answers.has(id.toUpperCase()));
  if (missing.length) { return rejectResponse(`Missing resolutions for ${missing.join(', ')}. Submit every outstanding finding together with px resolve.`); }
  const allowed = new Set(findings.map(id => id.toUpperCase()));
  if (tests !== 'none') { allowed.add('TESTS'); }
  const unexpected = output.items.filter(item => !allowed.has(item.findingId.toUpperCase())).map(item => item.findingId);
  if (unexpected.length) { return rejectResponse(`Unexpected resolutions for ${unexpected.join(', ')}. Answer only the outstanding findings in px resolve.`); }
  if (tests === 'required' && answers.get('TESTS') === 'pushed_back') {
    return { ...rejectResponse('The implementer disputed the retained test failure.'), repairRefused: true };
  }
  if (tests === 'required' && answers.get('TESTS') !== 'fixed') { return rejectResponse('Submit a fixed response for TESTS.'); }
  return null;
}

async function validateSelectedResolution(slug: string, implementer: string, submission: SubmittedResolution,
  options: ImplementerArtifactOptions, selected: SelectedRepairResponse): Promise<ImplementerArtifactFacts> {
  const { output, revision } = submission;
  const head = (options.headRevisionFn ?? headRevision)(options.executionContext.missionWorktree);
  if (submission.actor !== implementer || !head || revision !== head || (output.resultingRevision && output.resultingRevision !== head)) {
    return rejectResponse('The response must name the selected implementer and the current committed revision.');
  }
  if (isPausedImplementerDisposition(output.disposition)) {
    return { consumed: true, ok: true, disposition: output.disposition };
  }
  const { findings } = await currentFindingSnapshot(slug, options.missionStore);
  const requiredFindings = findings.length > 0 ? findings : selected.requiredFindings;
  const incomplete = checkFindingAnswers(output, requiredFindings, selected.tests ? 'required' : 'none');
  if (incomplete) { return incomplete; }
  return validateSelectedRevision(output, selected, head);
}

async function currentFindingSnapshot(slug: string, store: MissionStore | null | undefined) {
  const loaded = await store?.load(missionId(slug));
  if (loaded?.kind !== 'found' || !loaded.mission.review) { return { findings: [], version: undefined }; }
  const decision = currentReviewRound(loaded.mission.review).decision;
  return decision?.kind === 'changes-requested'
    ? { findings: decision.findings.map(finding => finding.id), version: loaded.version }
    : { findings: [], version: undefined };
}

async function validateSelectedRevision(output: ImplementerResolutionOutput, selected: SelectedRepairResponse,
  head: string): Promise<ImplementerArtifactFacts> {
  const testsOnly = selected.approved && output.disposition === 'CHANGES_MADE' && output.items.length === 1
    && output.items[0].findingId.toUpperCase() === 'TESTS' && output.items[0].kind === 'fixed';
  if (head === selected.originalRevision && testsOnly && selected.validateTestsRecheck) {
    const rejection = await selected.validateTestsRecheck();
    return rejection ?? { consumed: true, ok: true, disposition: output.disposition, testsOnly, resultingRevision: head };
  }
  if (output.disposition === 'CHANGES_MADE' && head === selected.originalRevision) {
    return rejectResponse('A claimed code fix needs a new committed revision.');
  }
  const invalidEvidence = await selected.validateCommittedTestsEvidence?.(head);
  return invalidEvidence ?? { consumed: true, ok: true, disposition: output.disposition, resultingRevision: head };
}

type ResolvedImplementerArtifactSet = {
  resolution: string | null;
  dispositionRaw: string | null;
  resolutionPath: string;
  dispositionPath: string;
};

function typedImplementerArtifactSet(slug: string, tmpDir: string, output: { items: readonly ReviewItemDisposition[]; evidence: readonly string[]; blockedReason?: string | null; disposition: string }): ResolvedImplementerArtifactSet {
  return {
    resolution: renderResolution(output),
    dispositionRaw: output.disposition,
    resolutionPath: reviewArtifactPath(slug, 'round-resolution.md', tmpDir),
    dispositionPath: reviewArtifactPath(slug, 'review-disposition.txt', tmpDir),
  };
}

function resolveImplementerArtifactSet(slug: string, options: { tmpDir: string; readArtifactFn: typeof readArtifactFile }): ResolvedImplementerArtifactSet {
  const resolutionResolved = resolveArtifactRead(slug, 'round-resolution.md', { tmpDir: options.tmpDir, readArtifactFn: options.readArtifactFn });
  const dispositionResolved = resolveArtifactRead(slug, 'review-disposition.txt', { tmpDir: options.tmpDir, readArtifactFn: options.readArtifactFn });
  return {
    resolution: resolutionResolved.value,
    dispositionRaw: dispositionResolved.value,
    resolutionPath: resolutionResolved.path,
    dispositionPath: dispositionResolved.path,
  };
}

type ImplementerArtifactFailure = { consumed: true; ok: false; failureReason?: FailureReason; diagnostic: string };

/** Name which of the two required implementer artifacts is missing, and why that is fatal. */
function reportIncompleteImplementerArtifacts(context: {
  slug: string; resolution: string | null; disposition: string | null;
  resolutionPath: string; dispositionPath: string;
  providerEnabled: boolean; error: (_msg: string) => void;
}): ImplementerArtifactFailure {
  const { slug, resolutionPath, dispositionPath, providerEnabled, error } = context;
  const missing: string[] = [];
  if (!context.resolution) { missing.push('round-resolution'); }
  if (!context.disposition) { missing.push('disposition'); }
  const expected = `Incomplete implementer artifacts for ${slug}. Expected ${resolutionPath} and ${dispositionPath}.`;
  if (providerEnabled) {
    error(fmt.status('FAIL', expected));
  } else {
    error(fmt.status('FAIL', `${expected} No provider review posted (provider=none); add review-disposition.txt and a round resolution, or use \`node parallix review <slug> --submit-review approve\`.`));
  }
  return { consumed: true, ok: false, diagnostic: `Implementer artifacts incomplete: missing ${missing.join(', ')}` };
}

/**
 * Item dispositions and the blocked reason carried by a round resolution. A
 * malformed disposition list yields none rather than failing the round; a
 * BLOCKED disposition falls back to prose when no structured reason was given.
 */
function parseImplementerResolution(resolution: string, disposition: string, output?: ImplementerResolutionOutput): { itemDispositions: ReviewItemDisposition[]; blockedReason: string | null } {
  if (output) {
    return { itemDispositions: output.items.map(({ findingId, kind }) => ({ findingId, kind })), blockedReason: output.blockedReason ?? null };
  }
  let itemDispositions: ReviewItemDisposition[] = [];
  let blockedReason: string | null = null;
  try {
    itemDispositions = [...parseResolutionDispositions(resolution)];
    const blockedMatch = resolution.match(/blocked_reason:\s*"([^"]*)"/i);
    if (blockedMatch) { blockedReason = blockedMatch[1]; }
  } catch {
    itemDispositions = [];
  }
  if (disposition === 'BLOCKED' && !blockedReason) {
    const match = resolution.match(/blocked.*?:\s*(.+)/i);
    if (match) { blockedReason = match[1].trim(); }
  }
  return { itemDispositions, blockedReason };
}

/**
 * Close the round on the aggregate so the next review preparation can open round N+1 on
 * the same pull request. Returns a failure result, or null when the round
 * closed (or was already closed).
 */
async function closeImplementerRound(slug: string, context: {
  disposition: string; itemDispositions: ReviewItemDisposition[]; worktree: string;
  implementer: string; round: number; phase: ReviewPhase; resolution: string; blockedReason: string | null; providerEnabled: boolean;
  revision: string; testsRecheck: boolean; options: ImplementerArtifactOptions; log: (_msg: string) => void; error: (_msg: string) => void;
}): Promise<ImplementerArtifactFailure | null> {
  const { disposition, itemDispositions, options, log, error } = context;
  const recordImplementerResolutionFn = options.recordImplementerResolutionFn || recordImplementerResolution;
  const resultingRevision = context.revision;
  const recorded = await recordImplementerResolutionFn(slug, {
    itemDispositions: options.output?.items ?? itemDispositions,
    disposition,
    evidence: `${disposition} — implementer round summary for ${slug}`,
    resultingRevision,
    ...(context.testsRecheck ? { retainedTestsEvidence: options.output?.evidence.join('\n') ?? '' } : {}),
    respondedAt: new Date().toISOString(),
    publicationEvents: context.providerEnabled || context.testsRecheck ? implementerPublicationEventDrafts({
      slug, implementer: context.implementer, round: context.round, phase: context.phase,
      resolution: context.resolution, disposition, itemDispositions, blockedReason: context.blockedReason,
      providerEnabled: context.providerEnabled, revision: resultingRevision,
    }) : undefined,
    ...(options.expectedVersion === undefined ? {} : { expectedVersion: options.expectedVersion }),
  }, {
    missionStore: options.missionStore,
    sameReviewedChange: createGitChangeIdentity(context.worktree).sameReviewedChange,
  });
  if (recorded.outcome === 'failed') {
    error(fmt.status('FAIL', `Could not record the implementer resolution for ${slug}: ${recorded.diagnostic}`));
    return { failureReason: failureReason('infrastructure', 'review-preparation'), consumed: true, ok: false, diagnostic: `Implementer resolution persist failed: ${recorded.diagnostic}` };
  }
  if (recorded.outcome === 'unchanged') {
    if (recorded.noRevisionChange) {
      return { consumed: true, ok: false, diagnostic: recorded.reason };
    }
    log(fmt.status('INFO', `Implementer resolution for ${slug} already recorded (${recorded.reason}).`));
  }
  return null;
}

function implementerPublicationEventDrafts(params: {
  slug: string; implementer: string; round: number; phase: ReviewPhase; resolution: string; disposition: string;
  itemDispositions: readonly ReviewItemDisposition[]; blockedReason: string | null; providerEnabled: boolean; revision: string;
}): readonly ReviewEventDraft[] {
  const reference = (eventType: 'implementer_round_summary' | 'implementer_disposition') => params.providerEnabled
    ? reviewPublicationReference({ slug: params.slug, round: params.round, actor: params.implementer, revision: params.revision, eventType, target: 'comment' })
    : null;
  return [{
    eventType: VALID_EVENT_TYPES.IMPLEMENTER_ROUND_SUMMARY,
    roundNumber: params.round, phase: params.phase, actor: params.implementer, content: params.resolution,
    disposition: null, verdict: null, itemDispositions: params.itemDispositions,
    blockedReason: params.disposition === 'BLOCKED' ? params.blockedReason : null,
    followUpReference: reference('implementer_round_summary'),
  }, {
    eventType: VALID_EVENT_TYPES.IMPLEMENTER_DISPOSITION,
    roundNumber: params.round, phase: params.phase, actor: params.implementer,
    content: `Autonomous review disposition: ${params.disposition}`,
    disposition: params.disposition, verdict: null, itemDispositions: null, blockedReason: null,
    followUpReference: reference('implementer_disposition'),
  }];
}

/** Mirror the round resolution and its disposition onto the pull request. */
async function mirrorImplementerArtifacts(slug: string, context: {
  resolution: string; disposition: string; implementer: string;
  round: number; revision: string;
  options: ImplementerArtifactOptions; log: (_msg: string) => void; error: (_msg: string) => void;
}): Promise<ImplementerArtifactFailure | null> {
  const { resolution, disposition, implementer, options, log, error } = context;
  const postOptions = {
    executionContext: options.executionContext, reviewIdentity: implementer, readTokenFn: options.readTokenFn,
    postCommentFn: options.postCommentFn, getCommentsFn: options.getCommentsFn,
    buildMetadataFooterFn: options.buildMetadataFooterFn, configuration: options.configuration,
    missionStore: options.missionStore, log, error,
  };
  for (const [body, label, eventType] of [
    [resolution, 'resolution', 'implementer_round_summary'],
    [`Autonomous review disposition: ${disposition}`, 'disposition', 'implementer_disposition'],
  ] as const) {
    const result = await postWorkflowComment(slug, body, {
      ...postOptions,
      publication: { slug, round: context.round, actor: implementer, revision: context.revision, eventType, target: 'comment' },
    });
    if (!result.ok) {
      return { failureReason: failureReason('infrastructure', 'review-preparation'), consumed: true, ok: false, diagnostic: `Implementer ${label} post failed: ${result.error ?? 'Forgejo did not confirm delivery. Check provider access and retry.'}` };
    }
  }
  return null;
}

/** Persist the implementer round-summary and disposition events to the repo store. */
async function persistImplementerEvents(params: {
  slug: string;
  implementer: string;
  round: number | undefined;
  phase: ReviewPhase | undefined;
  resolution: string;
  disposition: string;
  itemDispositions: ReviewItemDisposition[];
  blockedReason: string | null;
  createEventFn: RepoEventFn;
  missionStore?: MissionStore | null;
  executionContext: LiveMissionExecutionContext;
  log: (_msg: string) => void;
  error: (_msg: string) => void;
  providerEnabled: boolean;
  revision: string;
}): Promise<{ ok: true } | { ok: false; failureReason?: FailureReason; diagnostic: string }> {
  const { slug, implementer, round, phase, resolution, disposition, itemDispositions, blockedReason, createEventFn, executionContext, log, error } = params;
  const publication = (eventType: 'implementer_round_summary' | 'implementer_disposition') => params.providerEnabled
    ? reviewPublicationReference({ slug, round: round!, actor: implementer, revision: params.revision, eventType, target: 'comment' })
    : null;
  const summaryEventResult = await createEventFn(slug, VALID_EVENT_TYPES.IMPLEMENTER_ROUND_SUMMARY, {
    content: resolution, round, phase, actor: implementer,
    itemDispositions,
    ...(disposition === 'BLOCKED' && blockedReason ? { blockedReason } : {}),
    ...(publication('implementer_round_summary') ? { followUpReference: publication('implementer_round_summary')! } : {}),
  }, { executionContext, missionStore: params.missionStore, skipGit: true, log: log, error });

  if (!summaryEventResult.ok) {
    const summaryErr = (summaryEventResult as { error?: string }).error;
    error(fmt.status('FAIL', `Failed to persist implementer round summary to repo store: ${summaryErr}`));
    return { failureReason: failureReason('infrastructure', 'review-preparation'), ok: false, diagnostic: `Implementer artifact persist failed (round-summary): ${summaryErr}` };
  }

  const dispositionEventResult = await createEventFn(slug, VALID_EVENT_TYPES.IMPLEMENTER_DISPOSITION, {
    content: `Autonomous review disposition: ${disposition}`, round, phase, actor: implementer, disposition,
    ...(publication('implementer_disposition') ? { followUpReference: publication('implementer_disposition')! } : {}),
  }, { executionContext, missionStore: params.missionStore, skipGit: true, log: log, error });

  if (!dispositionEventResult.ok) {
    const dispErr = (dispositionEventResult as { error?: string }).error;
    error(fmt.status('FAIL', `Failed to persist implementer disposition to repo store: ${dispErr}`));
    return { failureReason: failureReason('infrastructure', 'review-preparation'), ok: false, diagnostic: `Implementer artifact persist failed (disposition): ${dispErr}` };
  }

  log(fmt.status('INFO', `Persisted implementer artifacts to repo store: ${(summaryEventResult as { path?: string }).path}, ${(dispositionEventResult as { path?: string }).path}`));
  return { ok: true };
}

function prepareImplementerArtifacts(slug: string, options: ImplementerArtifactOptions) {
  const log = options.log || fmt.log.plain;
  const error = options.error || fmt.log.plainError;
  const readArtifactFn = options.readArtifactFn || readArtifactFile;
  const deleteArtifactFn = options.deleteArtifactFn || deleteArtifactFile;
  const worktree = options.executionContext.missionWorktree;
  const tmpDir = options.tmpDir || resolveArtifactDir(worktree);
  const providerEnabled = resolveProviderEnabled(options, worktree);

  const artifacts = options.output
    ? typedImplementerArtifactSet(slug, tmpDir, options.output)
    : resolveImplementerArtifactSet(slug, { tmpDir, readArtifactFn });
  const disposition = normalizeDisposition(artifacts.dispositionRaw || '');
  const hasAny = artifacts.resolution !== null || artifacts.dispositionRaw !== null;

  return { log, error, deleteArtifactFn, worktree, providerEnabled, artifacts, disposition, hasAny };
}

async function publishImplementerArtifacts(context: {
  slug: string; implementer: string; round: number; phase: ReviewPhase; resolution: string; disposition: string;
  itemDispositions: ReviewItemDisposition[]; blockedReason: string | null; providerEnabled: boolean;
  worktree: string; revision: string; testsRecheck: boolean; options: ImplementerArtifactOptions; log: (_message: string) => void; error: (_message: string) => void;
}): Promise<ImplementerArtifactFailure | null> {
  const { slug, implementer, round, phase, resolution, disposition, itemDispositions, blockedReason,
    providerEnabled, worktree, revision, options, log, error } = context;
  if (!context.testsRecheck) {
    const persisted = await persistImplementerEvents({
      slug, implementer, round, phase, resolution, disposition, itemDispositions, blockedReason,
      createEventFn: options.createEventFn || createEvent, executionContext: options.executionContext, log, error,
      missionStore: options.missionStore,
      providerEnabled, revision,
    });
    if (!persisted.ok) { return { consumed: true, ...persisted }; }
  }
  await consumeImplementerHumanNotes(slug, implementer, providerEnabled, worktree, options, log, error);
  if (!providerEnabled) {
    log(fmt.status('INFO', `Review provider disabled; skipping PR mirroring for ${slug}`));
    return null;
  }
  return mirrorImplementerArtifacts(slug, {
    resolution, disposition, implementer, round, revision, options, log, error,
  });
}

export async function consumeImplementerArtifacts(
  slug: string,
  implementer: string,
  options: ImplementerArtifactOptions
): Promise<ImplementerArtifactFacts & { pending?: boolean }> {
  const { output } = options;
  const worktree = options.executionContext.missionWorktree;
  const responseId = options.configuration?.forwardedEnvironment.PARALLIX_REVIEW_RESPONSE_ID
    ?? inProcessResponseId(slug, worktree);
  let expectedVersion = options.expectedVersion;
  // The CLI submits a list of finding answers. Internal callers also submit prose-only resolutions.
  if (output?.items.length && !isPausedImplementerDisposition(output.disposition)) {
    const snapshot = await currentFindingSnapshot(slug, options.missionStore);
    const incomplete = checkFindingAnswers(output, snapshot.findings, responseId ? 'pending' : 'none');
    if (incomplete) { return incomplete; }
    expectedVersion ??= snapshot.version;
  }
  if (output && responseId) {
    const revision = (options.headRevisionFn ?? headRevision)(worktree);
    return submitSelectedResolution(slug, worktree, responseId,
      { actor: implementer, revision, output, expectedVersion: options.expectedVersion });
  }
  const selected = options.selectedResponse;
  if (selected) {
    return consumeSelectedSubmission(slug, options.executionContext.missionWorktree, selected.id,
      options.readArtifactFn, options.deleteArtifactFn, submitted => reconcileSubmission(slug, implementer, options, selected, submitted));
  }
  return recordImplementerArtifacts(slug, implementer, { ...options, expectedVersion });
}

async function reconcileSubmission(slug: string, implementer: string, options: ImplementerArtifactOptions,
  selected: SelectedRepairResponse, submitted: SubmittedResolution | { diagnostic: string }): Promise<ImplementerArtifactFacts> {
  if ('diagnostic' in submitted) { return rejectResponse(submitted.diagnostic); }
  // Bind the eventual audit write to the snapshot that precedes validation.
  const loaded = await options.missionStore?.load(missionId(slug));
  const expectedVersion = submitted.expectedVersion ?? (loaded?.kind === 'found' ? loaded.version : undefined);
  const stale = await staleReviewWrite(slug, expectedVersion, options.missionStore);
  if (stale) { return rejectResponse(stale); }
  const validated = await validateSelectedResolution(slug, implementer, submitted, options, selected);
  if (!validated.ok) { return validated; }
  const recorded = await recordImplementerArtifacts(slug, implementer, {
    ...options, expectedVersion, output: { ...submitted.output, resultingRevision: submitted.revision },
  }, Boolean(validated.testsOnly), submitted.revision);
  return recorded.ok ? { ...recorded, testsOnly: validated.testsOnly, resultingRevision: submitted.revision } : recorded;
}

async function recordImplementerArtifacts(slug: string, implementer: string, options: ImplementerArtifactOptions,
  testsRecheck = false, requiredRevision?: string): Promise<ImplementerArtifactFacts> {
  const { log, error, deleteArtifactFn, worktree, providerEnabled, artifacts, disposition, hasAny } = prepareImplementerArtifacts(slug, options);

  if (!hasAny) { return { consumed: false }; }
  if (!artifacts.resolution || !disposition) {
    return reportIncompleteImplementerArtifacts({ slug, resolution: artifacts.resolution, disposition, resolutionPath: artifacts.resolutionPath, dispositionPath: artifacts.dispositionPath, providerEnabled: Boolean(providerEnabled), error });
  }

  const staleResolution = await staleReviewWrite(slug, options.expectedVersion, options.missionStore);
  if (staleResolution) {
    error(fmt.status('FAIL', staleResolution));
    return { consumed: true, ok: false, diagnostic: staleResolution };
  }

  const { round, phase } = await implementerArtifactRound(slug, worktree, options);
  const { itemDispositions, blockedReason } = parseImplementerResolution(artifacts.resolution, disposition, options.output);
  const publication = artifactPublicationRevision(Boolean(providerEnabled), {
    store: options.missionStore, explicit: options.output?.resultingRevision, worktree,
    requiredRevision,
    head: options.headRevisionFn ?? headRevision, slug,
  });
  if (!publication.ok) { return { consumed: true, ok: false, diagnostic: publication.error, resultingRevision: options.output?.resultingRevision }; }

  // Close the round on the aggregate. `ready-for-next-round` is the state the
  // next review preparation needs to open round N+1 on the same pull request.
  //
  // Committed before the round-summary events, and pinned to the version the
  // caller read: the events advance the Mission, so a resolution recorded after
  // them could neither check the caller's version nor notice a concurrent write
  // that landed in between. The recorder saves with a compare-and-swap on the
  // version it checks, which is what makes this atomic rather than pre-checked.
  if (disposition !== 'BLOCKED') {
    const closed = await closeImplementerRound(slug, {
      disposition, itemDispositions, worktree, implementer, round, phase, resolution: artifacts.resolution,
      blockedReason, providerEnabled: Boolean(providerEnabled), revision: publication.revision, testsRecheck, options, log, error,
    });
    if (closed) { return closed; }
  }

  const publicationFailure = await publishImplementerArtifacts({
    slug, implementer, round, phase, resolution: artifacts.resolution, disposition, itemDispositions, blockedReason,
    providerEnabled: Boolean(providerEnabled), worktree, revision: publication.revision, testsRecheck, options, log, error,
  });
  if (publicationFailure) { return publicationFailure; }

  if (!options.output) {
    deleteArtifactFn(artifacts.resolutionPath);
    deleteArtifactFn(artifacts.dispositionPath);
  }

  return { consumed: true, ok: true, disposition };
}

async function consumeImplementerHumanNotes(slug: string, implementer: string, providerEnabled: boolean, worktree: string, options: ImplementerArtifactOptions, log: (message: string) => void, error: (message: string) => void): Promise<void> {
  if (providerEnabled && options.readTokenFn && options.getCommentsFn) {
    await consumeHumanNotes(slug, implementer, {
      getCommentsFn: options.getCommentsFn,
      createEventFn: options.createEventFn || createEvent,
      readTokenFn: options.readTokenFn,
      reviewIdentity: implementer,
      executionContext: options.executionContext,
      writeReviewStateFn: options.writeReviewStateFn,
      currentState: options.currentState,
      configuration: options.configuration,
      log: log,
      error
    });
  }

}

async function implementerArtifactRound(slug: string, worktree: string, options: ImplementerArtifactOptions) {
  const currentState = await Promise.resolve((options.readReviewStateFn || readReviewState)(slug, worktree));
  const round = currentState?.round ?? 1;
  const phase = currentState?.phase ?? 'fixing';
  return { round, phase };
}
