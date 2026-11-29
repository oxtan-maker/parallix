import { reconcileExecutionActivity, type ExecutionActivity, type ExecutionActivitySnapshot } from '../../domain/execution-activity.js';

/** Closed activity intervals of one repository's history, kept in publication order. */
export type Interval = readonly [number, number];

export function interval(start: string | null, end: string | null): Interval[] {
  const a = start === null ? Number.NaN : Date.parse(start), b = end === null ? Number.NaN : Date.parse(end);
  return Number.isFinite(a) && Number.isFinite(b) && b >= a ? [[a, b]] : [];
}

export type ActivityEvent = ExecutionActivity & { readonly sourceId: string };
type OpenSource = { phase: string; start: string; event: ActivityEvent };

export class ActivityCosts {
  readonly sources = new Map<string, OpenSource>();
  readonly repair: Interval[] = [];
  readonly review: Interval[] = [];
  readonly waiting: Interval[] = [];
  private readonly seenReview = new Set<string>();
  // Keep an unfinished operation diagnostic even when a later operation starts.
  private readonly operations = new Map<string, ExecutionActivitySnapshot>();
  accept(event: ActivityEvent): void {
    const operation = JSON.stringify([event.missionId, event.operationId]);
    const previous = this.operations.get(operation) ?? null;
    const { sourceId } = event;
    const outcome = reconcileExecutionActivity(previous, event, sourceId);
    if (!outcome.accepted || !outcome.snapshot) { return; }
    const snapshot = outcome.snapshot;
    // Pre-fence history reused a source for separate, explicitly ended brackets.
    const legacySource = event.operationGeneration === null || event.operationGeneration === undefined;
    this.operations.set(operation, legacySource && event.state === 'ended'
      ? { ...snapshot, closedSources: snapshot.closedSources.filter(source => source !== sourceId) } : snapshot);
    this.measureSources(operation, previous, snapshot, event);
  }
  private measureSources(operation: string, previous: ExecutionActivitySnapshot | null, snapshot: ExecutionActivitySnapshot, event: ActivityEvent): void {
    const { sourceId, occurredAt } = event;
    const key = (source: string) => JSON.stringify([operation, source]);
    const prior = this.sources.get(key(sourceId));
    const continuing = new Set(snapshot.frames.map(frame => frame.event));
    const measuredUntil = previous?.pendingTermination?.occurredAt ?? occurredAt;
    for (const frame of previous?.frames ?? []) {
      if (continuing.has(frame.event)) { continue; }
      const frameKey = key(frame.sourceId);
      const open = this.sources.get(frameKey);
      if (open) { this.close(open, measuredUntil); this.sources.delete(frameKey); }
    }
    if (continuing.has(event) && event.state === 'running') {
      const phase = this.reviewPhase(event, prior?.phase);
      this.sources.set(key(sourceId), { phase, start: occurredAt, event });
    }
  }
  private close(prior: OpenSource, at: string): void {
    const times = interval(prior.start, at);
    if (['repair', 'review-response', 'recovery'].includes(prior.phase)) { this.repair.push(...times); }
    if (prior.phase === 're-review') { this.review.push(...times); }
    if (prior.phase === 'waiting') { this.waiting.push(...times); }
  }
  private reviewPhase(event: ActivityEvent, prior?: string): string {
    if (event.purpose === 'repair') { return 'repair'; }
    if (event.phase !== 'review') { return event.phase; }
    const repeated = this.seenReview.has(event.missionId) && !['review', 're-review'].includes(prior ?? '');
    this.seenReview.add(event.missionId);
    return repeated || prior === 're-review' ? 're-review' : 'review';
  }
}
