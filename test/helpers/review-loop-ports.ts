import { reviewFindingId, reviewStatus } from '../../src/domain/review.js';
import { missionId } from '../../src/domain/mission.js';
import { renderReviewLoopEvent } from '../../src/adapters/review/review-loop-presentation.js';
import fs from 'node:fs';
import { afterEach } from 'node:test';
import { mkdtemp } from './temp-dir.js';

/**
 * Fake review-loop mechanism ports for application review-loop tests.
 *
 * Every port reports a neutral fact by default (provider disabled, nothing
 * consumed, checks pass); a test overrides only the methods its scenario
 * observes. The recorded effects let a test assert what the application loop
 * decided without any provider, Git, process, or filesystem mechanism.
 */
import { ReviewState } from '../../src/adapters/review/review-state.js';
import type {
  ReviewAgentLaunch, ReviewAgentPort, ReviewArtifactPort, ReviewControllerLock, ReviewerRoutingPort, ReviewReviewPreparationPort,
  ReviewLoopOutput, ReviewLoopPorts, ReviewLoopState, ReviewProviderPort, ReviewStatePort, ReviewTaskMirrorPort, PreReviewPort, HumanFeedbackPort,
} from '../../src/application/ports/review-round.js';
import type { LoopContext } from '../../src/application/review-loop/round.js';

const ownedWorktrees = new Set<string>();
afterEach(() => {
  for (const worktree of ownedWorktrees) {
    fs.rmSync(worktree, { recursive: true, force: true });
    ownedWorktrees.delete(worktree);
  }
});

function isolatedWorktree(): string {
  const worktree = mkdtemp('review-loop-worktree-');
  ownedWorktrees.add(worktree);
  return worktree;
}

export interface ReviewLoopFakeOverrides {
  readonly slug?: string;
  /** The persisted round the state port starts with. */
  readonly state?: ReviewLoopState | null;
  readonly branch?: string;
  readonly worktree?: string;
  readonly stateport?: Partial<ReviewStatePort>;
  readonly task?: Partial<ReviewTaskMirrorPort>;
  readonly reviewPreparation?: ReviewReviewPreparationPort | null;
  /** A provider port (merged over the fake provider) or null for provider=none. */
  readonly provider?: Partial<ReviewProviderPort> | null;
  readonly humanFeedback?: Partial<HumanFeedbackPort>;
  readonly routing?: Partial<ReviewerRoutingPort>;
  readonly agents?: Partial<ReviewAgentPort>;
  readonly artifacts?: Partial<ReviewArtifactPort>;
  readonly preReview?: Partial<PreReviewPort>;
  readonly output?: Partial<ReviewLoopOutput>;
  readonly lock?: ReviewControllerLock;
  readonly missionStore?: ReviewLoopPorts['missionStore'];
  readonly lifecycle?: ReviewLoopPorts['lifecycle'];
  readonly reviewStarts?: ReviewLoopPorts['reviewStarts'];
  readonly actionHistory?: ReviewLoopPorts['actionHistory'];
  readonly policyActions?: ReviewLoopPorts['policyActions'];
}

export interface ReviewLoopFake {
  readonly ports: ReviewLoopPorts;
  readonly logs: string[];
  readonly errors: string[];
  readonly exits: number[];
  readonly launches: ReviewAgentLaunch[];
  /** JSON snapshots of every persisted state, in write order. */
  readonly writes: Record<string, unknown>[];
  /** Backlog mirror effects: `active`, `review`, `approved`, `assign:<agent>`. */
  readonly mirrors: string[];
  readonly stops: string[];
  current(): ReviewLoopState | null;
}

/** The fake provider: an open PR, no review, no disposition. */
export function fakeProvider(overrides: Partial<ReviewProviderPort> = {}): ReviewProviderPort {
  return {
    ensureReachable: async () => true,
    dismissApproval: async () => {},
    openPullRequest: () => ({ kind: 'pull-request' as const, provider: 'forgejo', id: '7', url: null, sourceBranch: 'mission/fake', targetBranch: 'main' }),
    readRequestedChanges: async (_reviewer, since) => ({ disposition: 'REQUEST_CHANGES',
      findings: [{ id: reviewFindingId('F1'), summary: 'Provider fixture finding', location: null }], comment: 'Provider fixture finding', revision: null, decidedAt: since }),
    readResolution: async (_implementer, since) => ({ disposition: 'CHANGES_MADE', itemDispositions: [], evidence: 'Provider fixture resolution', respondedAt: since }),
    latestReview: async () => null,
    pollReview: async () => null,
    pollDisposition: async () => null,
    publishRevision: () => ({ ok: true as const, status: 0, detail: '' }),
    ...overrides,
  };
}

/**
 * The smallest usable policy, following the durable Review when a Mission store is bound and the persisted
 * loop state otherwise: review while undecided, repair after requested changes, the human turn once approved.
 * Tests override it to script other choices.
 */
function phasePolicyActions(read: () => ReviewLoopState | null, slug: string,
  store: ReviewLoopPorts['missionStore']): NonNullable<ReviewLoopPorts['policyActions']> {
  return {
    select: async () => {
      const loaded = store ? await store.load(missionId(slug)) : null;
      const status = loaded?.kind === 'found' && loaded.mission.review ? reviewStatus(loaded.mission.review) : null;
      const phase = status === 'approved' ? 'approved' : status === 'awaiting-implementation' ? 'fixing' : read()?.phase;
      return { action: phase === 'fixing' ? 'repair-agent' as const : phase === 'approved' ? 'human' as const : 'agent' as const, failure: null };
    },
    runTests: async () => ({ kind: 'not-selected' as const }),
    rebaseInProgress: () => false,
  };
}

export function fakeReviewLoopPorts(overrides: ReviewLoopFakeOverrides = {}): ReviewLoopFake {
  const slug = overrides.slug ?? 'fake-mission';
  const logs: string[] = [];
  const errors: string[] = [];
  const exits: number[] = [];
  const launches: ReviewAgentLaunch[] = [];
  const writes: Record<string, unknown>[] = [];
  const mirrors: string[] = [];
  const stops: string[] = [];
  let actionCount = 0;
  let current: ReviewLoopState | null = overrides.state ?? null;
  const state: ReviewStatePort = {
    read: async () => current,
    persist: async next => { current = next; writes.push(JSON.parse(JSON.stringify(next))); },
    recordApproval: async next => { await state.persist(next); return 'recorded'; },
    recordRequestedChanges: async () => 'recorded',
    recordResolution: async () => {},
    reset: async () => { current = null; return true; },
    create: identity => new ReviewState(slug, identity),
    resume: persisted => ReviewState.from(persisted.slug, persisted as ReviewState),
    openRound: async next => { next.phase = 'reviewing'; await state.persist(next); return { ok: true }; },
    // Without a Review authority the policy is a no-op: one reviewer, historical single approval.
    recordReviewerPolicy: async () => {},
    reviewerProgress: async () => null,
    replaceReviewer: async () => null,
    ...overrides.stateport,
  };
  const ports: ReviewLoopPorts = {
    branch: overrides.branch ?? `mission/${slug}`,
    worktree: overrides.worktree ?? isolatedWorktree(),
    polling: { intervalMs: 10_000, timeoutMs: 600_000 },
    state,
    task: {
      task: { ok: true, taskFile: `/tmp/${slug}.md`, matches: [] },
      implementer: () => null,
      status: () => 'review',
      reportUnresolved: () => { errors.push(`unresolved task for ${slug}`); },
      mirror: async lane => { mirrors.push(lane); },
      mirrorApproved: async () => { mirrors.push('approved'); },
      assign: agent => { mirrors.push(`assign:${agent}`); return true; },
      ...overrides.task,
    },
    reviewPreparation: overrides.reviewPreparation ?? null,
    provider: overrides.provider === undefined || overrides.provider === null ? null : fakeProvider(overrides.provider),
    humanFeedback: { reconcile: async () => null, acknowledge: async () => {}, ...overrides.humanFeedback },
    routing: {
      eligibleFamilies: () => ['codex', 'claude'],
      launcherStatus: () => ({ supported: true, detail: '' }),
      nominate: excluded => {
        const nominee = ports.routing.eligibleFamilies().find(agent => !excluded.has(agent));
        if (!nominee) { throw new Error('no eligible reviewer'); }
        return nominee;
      },
      runtimeMatrix: () => [],
      ...overrides.routing,
    },
    agents: {
      dryRunPrompt: async role => `${role} prompt`,
      recordStage: async () => {},
      ...overrides.agents,
      // Every launch is recorded; an override decides only what it reports.
      launch: async launch => {
        launches.push(launch);
        return overrides.agents?.launch ? await overrides.agents.launch(launch) : { agent: launch.agent, result: { status: 0 } };
      },
    },
    artifacts: {
      consumeReviewer: async () => ({ consumed: false }),
      consumeImplementer: async () => ({ consumed: false }),
      ...overrides.artifacts,
    },
    preReview: {
      rebase: async () => ({ ok: true as const }),
      runGate: async () => ({ ok: true as const }),
      reviewBaseline: () => 'baseline',
      head: () => 'head-1',
      ...overrides.preReview,
    },
    ...(overrides.reviewStarts ? { reviewStarts: overrides.reviewStarts } : {}),
    actionHistory: overrides.actionHistory ?? {
      count: async () => actionCount,
      record: async input => ({
        schemaVersion: 1,
        repositoryId: 'fixture-repository',
        missionId: slug as import('../../src/domain/mission.js').MissionId,
        ...input,
        actionSequence: ++actionCount,
        failureReason: null,
        idempotencyKey: `fake-review-action:${slug}:${actionCount}`,
        recordedAt: new Date().toISOString(),
      }),
    },
    policyActions: overrides.policyActions ?? phasePolicyActions(() => current, slug, overrides.missionStore ?? null),
    output: {
      emit: event => renderReviewLoopEvent(event, ports.output),
      log: message => { logs.push(message); },
      error: message => { errors.push(message); },
      exit: code => { exits.push(code); },
      onAutonomousStop: reason => { stops.push(reason); },
      ...overrides.output,
    },
    lock: overrides.lock ?? { tryAcquire: () => true, release: () => {} },
    missionStore: overrides.missionStore ?? null,
    lifecycle: overrides.lifecycle ?? null,
  };
  return { ports, logs, errors, exits, launches, writes, mirrors, stops, current: () => current };
}

/** A loop context over fake ports, for driving one application review-loop step. */
export function fakeLoopContext(fake: ReviewLoopFake, overrides: Partial<LoopContext> = {}): LoopContext {
  const state = fake.current() ?? new ReviewState('fake-mission', { reviewer: 'claude', implementer: 'codex' });
  return {
    ports: fake.ports,
    slug: 'fake-mission',
    focus: 'all',
    actionLimit: 40,
    actionCount: 0,
    reboundsPerRound: 6,
    dryRun: false,
    isContinue: false,
    operatorInvocation: false,
    operatorAllowanceReserved: false,
    verbose: false,
    initialRound: state.round,
    state,
    identities: { implementer: state.implementer ?? 'codex', reviewer: state.reviewer ?? 'claude' },
    emit: event => fake.ports.output.emit(event),
    exit: code => fake.ports.output.exit(code),
    escalateToHumanReview: async reason => { fake.stops.push(reason); },
    ...overrides,
  };
}
