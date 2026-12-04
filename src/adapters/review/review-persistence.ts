import { reviewerConsumeOutcome } from './review-reviewer-artifacts.js';
import type { MissionStore, SessionMarkerPort } from '../../application/domain-ports.js';
import type { MissionLifecycleService } from '../../application/mission-lifecycle-service.js';
import {
  readReviewRounds,
  readReviewState,
  resetReviewState,
  writeReviewState,
} from './review-state.js';
import { createEvent, readAllEvents } from './review-events.js';
import {
  consumeImplementerArtifacts,
  consumeReviewerArtifacts,
} from './review-artifacts.js';
import { parseReviewFindings } from './review-round.js';
import type { LiveMissionExecutionContext } from '../../application/ports/mission-execution-context.js';
import { parseReviewPublication } from './review-publication.js';
import { missionId } from '../../domain/mission.js';
import { currentReviewRound, type ReviewEventRecord } from '../../domain/review.js';
import { reviewerRequirementRevision } from '../../domain/reviewer-policy.js';
import { isEffectiveReviewerResult } from '../../domain/reviewer-result.js';

function publicationComplete(reference: string | null | undefined): boolean {
  const publication = parseReviewPublication(reference);
  return publication === null || publication.state === 'completed';
}

/**
 * Bind every review-state operation to the Mission authority.
 *
 * Verdict recorders receive the lifecycle service. Loop bookkeeping writes
 * only update the existing Review projection; they cannot approve a Mission.
 */
export function bindReviewPersistence(store: MissionStore | null, lifecycleService?: Pick<MissionLifecycleService, 'transition'> | null, sessionMarkerPort?: SessionMarkerPort | null) {
  const boundReadReviewState = (slug: string, rootDir?: string) => readReviewState(slug, rootDir, store);
  const boundCreateEvent = (
    slug: string,
    eventType: string,
    params: Parameters<typeof createEvent>[2],
    options: Parameters<typeof createEvent>[3],
  ) => createEvent(slug, eventType, params, { ...options, missionStore: store });
  const boundWriteReviewState: typeof writeReviewState = (slug, state, rootDir, options) =>
    writeReviewState(slug, state, rootDir, { ...options, missionStore: store });
  return {
    readReviewState: boundReadReviewState,
    readReviewRounds: (slug: string, rootDir?: string) => readReviewRounds(slug, rootDir, store),
    writeReviewState: boundWriteReviewState,
    resetReviewState: (slug: string, executionContext: LiveMissionExecutionContext) => resetReviewState(slug, executionContext, store, sessionMarkerPort),
    createEvent: boundCreateEvent,
    readAllEvents: (slug: string, options: Parameters<typeof readAllEvents>[1] = {}) =>
      readAllEvents(slug, { ...options, missionStore: store }),
    // The artifact consumers write review events and read the round they belong
    // to. Both reach the Mission aggregate, so both are bound here rather than
    // left on their unbound module defaults, which resolve no store at all.
    consumeReviewerArtifacts: (
      slug: string,
      reviewer: string,
      options: Parameters<typeof consumeReviewerArtifacts>[2],
    ) => consumeReviewerArtifacts(slug, reviewer, {
      ...options,
      createEventFn: boundCreateEvent,
      readReviewStateFn: boundReadReviewState,
      writeReviewStateFn: boundWriteReviewState,
      // The request-changes boundary: the reviewer's decision is persisted on
      // the aggregate and moves the Mission `review → active`, mirroring the
      // approval boundary bound through `writeReviewState`.
      missionStore: store,
      lifecycleService: lifecycleService ?? null,
    }),
    consumeImplementerArtifacts: (
      slug: string,
      implementer: string,
      options: Parameters<typeof consumeImplementerArtifacts>[2],
    ) => consumeImplementerArtifacts(slug, implementer, {
      ...options,
      createEventFn: boundCreateEvent,
      readReviewStateFn: boundReadReviewState,
      writeReviewStateFn: boundWriteReviewState,
      // Records the round's resolution, which is what leaves the review
      // `ready-for-next-round` for the next review preparation to advance.
      missionStore: store,
    }),
  };
}

/**
 * Every Mission-authority binding the review-loop mechanisms need, in one object.
 *
 * A composition root that spreads this cannot forget one of them. Omitting a
 * single binding does not degrade gracefully: the adapter default resolves no
 * Mission store, so the loop reports the mission as having no Review and the
 * reviewer's findings are never persisted.
 */
export function reviewLoopBindings(store: MissionStore, lifecycleService?: MissionLifecycleService | null, sessionMarkerPort?: SessionMarkerPort | null) {
  const persistence = bindReviewPersistence(store, lifecycleService, sessionMarkerPort);
  // Ordinary review completion comes from the persisted conversation.
  const reviewerOutput = async (
    slug: string,
    reviewer: string,
    _options: Parameters<typeof consumeReviewerArtifacts>[2],
  ) => {
    const loaded = await store.load(missionId(slug));
    if (loaded.kind !== 'found' || !loaded.mission.review) { return { consumed: false }; }
    const review = loaded.mission.review;
    const round = currentReviewRound(review);
    const revision = reviewerRequirementRevision(round);
    const startedAt = Date.parse(round.startedAt);
    const events = review.reviewEvents.filter(event => event.roundNumber === round.number
      && event.actor === reviewer && Date.parse(event.createdAt) >= startedAt);
    const readFindings = (matches: (_event: ReviewEventRecord) => boolean) =>
      parseReviewFindings(events.findLast(event => event.eventType === 'reviewer_findings' && matches(event))?.content ?? '');
    const localResult = (verdict: string, createdAt: string) => {
      const decision = verdict === 'approve' ? 'approved' : verdict === 'request-changes' ? 'changes-requested' : undefined;
      return round.reviewerResults?.findLast(candidate => candidate.agentFamily === reviewer
        && candidate.decision === decision && isEffectiveReviewerResult(candidate)
        && Date.parse(candidate.publishedAt) <= Date.parse(createdAt));
    };

    for (const outcome of events.toReversed()) {
      const { verdict } = outcome;
      if (outcome.eventType !== 'reviewer_outcome' || !verdict) { continue; }
      const publication = parseReviewPublication(outcome.followUpReference);
      if (publication) {
        if (publication.revision !== revision || publication.state !== 'completed') { continue; }
        const findings = readFindings(event => {
          const reference = parseReviewPublication(event.followUpReference);
          return reference?.revision === revision && reference.attempt === publication.attempt;
        });
        return reviewerConsumeOutcome(verdict, findings, reviewer, false, false, () => {});
      }

      // Local outcome events follow the durable result. Legacy events without a
      // matching result only have the round's original revision as evidence.
      const result = localResult(verdict, outcome.createdAt);
      if ((result?.revision ?? round.subject.revision) !== revision) { continue; }
      const findings = result?.findings ?? readFindings(event => !parseReviewPublication(event.followUpReference));
      return reviewerConsumeOutcome(verdict, findings, reviewer, false, false, () => {});
    }
    return { consumed: false };
  };
  const implementerOutput = async (
    slug: string,
    implementer: string,
    options: Parameters<typeof consumeImplementerArtifacts>[2],
  ) => {
    if (options.selectedResponse) { return persistence.consumeImplementerArtifacts(slug, implementer, options); }
    const worktree = options.executionContext.missionWorktree;
    const state = await persistence.readReviewState(slug, worktree);
    if (!state) { return { consumed: false }; }
    const events = await persistence.readAllEvents(slug, { rootDir: worktree });
    const disposition = [...events].reverse().find((event) =>
      event.event_type === 'implementer_disposition' && event.round === state.round && event.actor === implementer
      && publicationComplete(event.followup_reference)
      && Date.parse(event.timestamp) >= Date.parse(state.startedAt),
    );
    return disposition?.disposition
      ? { consumed: true, ok: true, disposition: disposition.disposition }
      : { consumed: false };
  };
  return {
    readReviewState: persistence.readReviewState,
    writeReviewState: persistence.writeReviewState,
    resetReviewState: persistence.resetReviewState,
    consumeReviewerArtifacts: reviewerOutput,
    consumeImplementerArtifacts: implementerOutput,
    missionStore: store,
    // The round-open boundary owns the `active → review` transition. Keep
    // this alongside the bound store so every loop composition receives both
    // parts of that authority.
    lifecycleService: lifecycleService ?? null,
  };
}
