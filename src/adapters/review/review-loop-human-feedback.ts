/** Normalize provider-authored human corrections into the application's feedback port. */
import * as crypto from 'node:crypto';
import type { MissionStore } from '../../application/domain-ports.js';
import type { HumanFeedbackPort } from '../../application/ports/review-round.js';
import type { ParallixConfiguration } from '../../application/ports/configuration.js';
import { WORKFLOW_AGENT_NAMES } from '../agents/agent-family-names.js';
import { CLASSIFIER_FORGEJO_USER } from './setup-review-repository.js';
import type { getComments, readToken } from './review-adapter.js';
import { VALID_EVENT_TYPES, type createEvent } from './review-events.js';
import type { LiveMissionExecutionContext } from '../../application/ports/mission-execution-context.js';
type ForgejoFeedbackComment = {
  readonly kind?: string;
  readonly id?: string;
  readonly user?: string;
  readonly isBot?: boolean;
  readonly created?: string;
  readonly updated?: string;
  readonly body?: string;
  readonly state?: string;
  readonly dismissed?: boolean;
  readonly location?: string;
  readonly reviewId?: string;
  readonly commitId?: string;
};

function isHumanAuthor(comment: ForgejoFeedbackComment, configuredAgents: ReadonlySet<string>): boolean {
  const author = (comment.user ?? '').trim().toLowerCase();
  return Boolean(author) && !comment.isBot && !configuredAgents.has(author) && !author.endsWith('[bot]');
}

function feedbackSource(comment: ForgejoFeedbackComment, index: number): string {
  const id = comment.id?.trim() || `legacy-${index}`;
  const revision = comment.updated?.trim() || comment.created?.trim() || '';
  const bodyHash = crypto.createHash('sha256').update(comment.body ?? '').digest('hex').slice(0, 16);
  return `forgejo:${comment.kind ?? 'comment'}:${id}:${revision}:${bodyHash}:${comment.location ?? ''}`;
}

/** Compare feedback content while preserving provider timestamps for audit. */
function feedbackContentIdentity(source: string): string {
  return source.replace(/^(forgejo:[^:]+:[^:]+):.*:([a-f0-9]{16}):/, '$1:$2:');
}

function isRequestChanges(comment: ForgejoFeedbackComment): boolean {
  return (comment.state ?? '').trim().toUpperCase() === 'REQUEST_CHANGES';
}

function isApproval(comment: ForgejoFeedbackComment): boolean {
  return comment.kind === 'review' && (comment.state ?? '').trim().toUpperCase() === 'APPROVED';
}

interface HumanFeedbackDependenciesBase {
  slug: string; branch: string; worktree: string; providerEnabled: boolean;
  strict?: boolean;
  configuration?: ParallixConfiguration;
  missionStore: MissionStore | null; log: (_msg: string) => void; error: (_msg: string) => void;
  fetchComments: typeof getComments; tokenFor: typeof readToken; recordHumanNote: typeof createEvent;
  /** Durable rule-(a) cancellation fence for an exact provider revision and round. */
  isHumanReviewWithdrawn?: (_round: number, _revision: string) => Promise<boolean>;
}
type HumanFeedbackDependencies = HumanFeedbackDependenciesBase & (
  | { readOnly: true }
  | { readOnly?: false; executionContext: LiveMissionExecutionContext }
);

async function readProviderFeedback(dependencies: HumanFeedbackDependencies, state: Parameters<HumanFeedbackPort['reconcile']>[0],
  revision: string | undefined) {
  const { branch, worktree, configuration, tokenFor, fetchComments } = dependencies;
  const providerOptions = { rootDir: worktree, configuration, expectedRevision: revision };
  const identity = state.reviewer || state.implementer;
  const token = identity ? tokenFor(identity, providerOptions) : null;
  const strict = dependencies.strict || Boolean(revision);
  if (!token) {
    if (strict) { throw new Error('Human review feedback token is unavailable'); }
    return null;
  }
  const comments = await fetchComments(branch, token, providerOptions);
  if (Array.isArray(comments)) { return comments; }
  if (strict) { throw new Error('Human review feedback is unavailable'); }
  return null;
}

export function composeHumanFeedback(dependencies: HumanFeedbackDependencies): HumanFeedbackPort {
  const { slug, providerEnabled, missionStore, log, error, recordHumanNote } = dependencies;
  return {
    async reconcile(state, revision) {
      if (!providerEnabled) { return null; }
      const comments = await readProviderFeedback(dependencies, state, revision);
      if (!comments) { return null; }
      const seen = new Set<unknown>(Array.isArray(state.metadata.humanFeedbackSources) ? state.metadata.humanFeedbackSources : []);
      const configuredAgents = new Set([...WORKFLOW_AGENT_NAMES, CLASSIFIER_FORGEJO_USER, state.reviewer ?? '', state.implementer ?? ''].map(value => value.toLowerCase()).filter(Boolean));
      const normalized = comments.map((comment, index) => ({ comment, index }))
        .filter(({ comment }) => !revision || comment.commitId === revision);
      const withdrawnApprovals = new Set<number>();
      if (dependencies.isHumanReviewWithdrawn) {
        await Promise.all(normalized.map(async ({ comment, index }) => {
          if (isApproval(comment) && comment.commitId
            && await dependencies.isHumanReviewWithdrawn!(state.round, comment.commitId)) {
            withdrawnApprovals.add(index);
          }
        }));
      }
      // Only human review bodies and their inline comments are operator
      // corrections. Issue prose is discussion, never a workflow command.
      const feedback = normalized
        .filter(({ comment }) => (comment.kind === 'review' || comment.kind === 'inline-comment') && isHumanAuthor(comment, configuredAgents))
        .map(({ comment, index }) => {
          const requested = isRequestChanges(comment);
          return {
            source: feedbackSource(comment, index), author: comment.user || 'unknown',
            state: comment.dismissed || withdrawnApprovals.has(index) ? 'dismissed' as const : 'current' as const,
            disposition: requested ? 'REQUEST_CHANGES' as const : null,
            approval: isApproval(comment), reason: comment.body || '',
            reviewId: comment.kind === 'inline-comment' ? comment.reviewId || comment.id || String(index) : comment.id || String(index),
            findings: requested ? [{ id: `human-${comment.kind}-${comment.id || index + 1}`, summary: comment.body || 'Operator requested changes' }] : [],
          };
        });
      const seenContent = new Set([...seen].filter((source): source is string => typeof source === 'string').map(feedbackContentIdentity));
      const unseen = feedback.filter(item => !seenContent.has(feedbackContentIdentity(item.source)));
      // Observation is not application. Keep current corrections unconsumed
      // until the loop commits their decision, including after revocation.
      const deferred = (item: typeof feedback[number]) => item.disposition === 'REQUEST_CHANGES' && item.state === 'current';
      const newFeedback = unseen.filter(item => !deferred(item));
      const consumedSources = new Set([...seen, ...newFeedback.map(item => item.source)]);
      state.metadata.humanFeedbackSources = [...consumedSources];
      state.metadata.humanFeedbackHistory = feedback.map(item => ({ source: item.source, author: item.author, state: item.state, disposition: item.disposition, reason: item.reason }));
      if (!dependencies.readOnly) {
        for (const item of newFeedback) {
          await recordHumanNote(slug, VALID_EVENT_TYPES.HUMAN_NOTE, {
            content: item.reason, actor: item.author, round: state.round, phase: state.phase,
            followUpReference: `${item.source}; state=${item.state}`,
          }, { executionContext: dependencies.executionContext, skipGit: true, missionStore, log, error });
        }
      }
      const currentRequest = [...unseen].reverse().find(item => item.disposition === 'REQUEST_CHANGES' && item.state === 'current');
      if (currentRequest) {
        const related = unseen.filter(item => item.disposition === 'REQUEST_CHANGES' && item.state === 'current' && item.reviewId === currentRequest.reviewId);
        const written = related.filter(item => item.reason.trim());
        return { ...currentRequest, reason: written.map(item => item.reason).join('\n'),
          findings: written.length ? written.flatMap(item => item.findings) : currentRequest.findings,
          records: unseen.filter(deferred).map(item => ({ source: item.source, author: item.author,
            reason: item.reviewId === currentRequest.reviewId ? item.reason : `Superseded by ${currentRequest.source}: ${item.reason}` })) };
      }
      return dismissedApprovalObservation(normalized, configuredAgents, withdrawnApprovals);
    },
    async acknowledge(state, feedback) {
      if (dependencies.readOnly) { return; }
      const records = feedback.records ?? [feedback];
      for (const record of records) {
        const result = await recordHumanNote(slug, VALID_EVENT_TYPES.HUMAN_NOTE, {
          content: record.reason, actor: record.author, round: state.round, phase: state.phase,
          followUpReference: `${record.source}; state=${feedback.state}`,
        }, { executionContext: dependencies.executionContext, skipGit: true, missionStore, log, error });
        if (!result.ok) { throw new Error(result.error || `Could not record human correction ${record.source}`); }
      }
      const consumedSources = new Set<unknown>(Array.isArray(state.metadata.humanFeedbackSources) ? state.metadata.humanFeedbackSources : []);
      for (const record of records) { consumedSources.add(record.source); }
      state.metadata.humanFeedbackSources = [...consumedSources];
    },
  };
}

function dismissedApprovalObservation(normalized: readonly { comment: ForgejoFeedbackComment; index: number }[],
  configuredAgents: ReadonlySet<string>, withdrawn = new Set<number>()): Awaited<ReturnType<HumanFeedbackPort['reconcile']>> {

  // A dismissal is relevant only when the newest review decision is the
  // approval that would otherwise authorize this continuation. Older or
  // dismissed change requests are historical facts, not permanent stops.
  const latestReview = [...normalized].reverse().find(({ comment }) => comment.kind === 'review');
  if (latestReview && (latestReview.comment.dismissed || withdrawn.has(latestReview.index))
    && isApproval(latestReview.comment) && isHumanAuthor(latestReview.comment, configuredAgents)) {
    // A dismissed approval remains the latest provider decision even
    // after its audit note has been consumed. It must stop this pass
    // every time; source de-duplication controls only event recording.
    return {
      source: feedbackSource(latestReview.comment, latestReview.index), author: latestReview.comment.user || 'unknown',
      state: 'dismissed', disposition: null, approval: true, reason: latestReview.comment.body || '', findings: [],
    };
  }
  return null;

}
