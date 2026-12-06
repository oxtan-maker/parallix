// The settled review-submission matrix owned by review-start-contract.test.ts (TASK-2882.02).
//
// One table enumerates every combination of mission lane (review/active), review
// status (awaiting-review, awaiting-implementation, ready-for-next-round,
// approved), the review-preparation pending flag (true/false), implementer
// resolution coverage (all/some/no) and candidate position (same/moved/
// moved-during-submission). Legal rows are built through real Mission
// lifecycle transitions (MissionLifecycleService over the domain command
// vocabulary) and real domain transitions (startReview, applyReviewerCommand,
// applyImplementerCommand); impossible combinations are accounted for by a
// named invariant instead of a constructed row. The matrix never touches a
// provider, Git, process or filesystem mechanism.
import test from 'node:test';
import assert from 'node:assert/strict';
import { agentFamily } from '../../../../src/domain/agents.js';
import { missionId } from '../../../../src/domain/mission.js';
import type { MissionCommand } from '../../../../src/domain/mission-workflow.js';
import { reviewPreparationNeeded } from '../../../../src/domain/mission-workflow.js';
import { recordApprovalSuperseded } from '../../../../src/domain/approval-coverage.js';
import {
  applyImplementerCommand, applyReviewerCommand, changeRevision, ConfiguredReviewerEligibility,
  currentReviewRound, reviewFindingId, reviewStatus, startReview, type Review,
} from '../../../../src/domain/review.js';
import { MissionLifecycleService } from '../../../../src/application/mission-lifecycle-service.js';
import { missionApprovalCoverage } from '../../../../src/application/approval-coverage.js';
import { fixtureMission, inMemoryTransitionStore } from '../../../fixtures/mission-builders.js';
import { persistReviewingRound } from '../../../../src/adapters/review/review-round-open.js';
import { ReviewState, readReviewState, writeReviewState } from '../../../../src/adapters/review/review-state.js';
import { runReviewLoop } from '../../../../src/application/review-loop/review-loop.js';
import { fakeReviewLoopPorts } from '../../../helpers/review-loop-ports.js';
import { submitFixtureReview } from '../../../helpers/review-preparation-ports.js';
import { BoardCommandController } from '../../../../src/application/controller/board-controller.js';
import { boardCommandRequest } from '../../../../src/application/controller/board-command.js';
import { makeExecutePorts } from '../../../fixtures/execute-mission-ports.js';
import { workflowOperationFixture } from '../../../helpers/workflow-operation-service.js';
import { workflowEligible } from '../../../../src/domain/workflow-command-policy.js';

const REVIEWER = agentFamily('claude');
const IMPLEMENTER = agentFamily('codex');
const ELIGIBILITY = ConfiguredReviewerEligibility.fromReviewStep({ eligible: [REVIEWER], strategy: 'random' });
const CANDIDATE = changeRevision('c'.repeat(40));
const REPAIRED = changeRevision('d'.repeat(40));
const MOVED = changeRevision('e'.repeat(40));
const MOVED_DURING = changeRevision('f'.repeat(40));
const OCCURRED_AT = '2026-12-02T09:00:00Z';
const FINDINGS = ['F1', 'F2'].map(id => ({ id: reviewFindingId(id), summary: `Finding ${id}`, location: null }));

type LaneStatus = 'review' | 'active';
type ReviewLane = 'awaiting-review' | 'awaiting-implementation' | 'ready-for-next-round' | 'approved';
type ResolutionCoverage = 'none' | 'some' | 'all';
type CandidatePosition = 'same' | 'moved' | 'moved-during-submission';

export interface MatrixCell {
  readonly status: LaneStatus;
  readonly review: ReviewLane;
  readonly pending: boolean;
  readonly resolutions: ResolutionCoverage;
  readonly candidate: CandidatePosition;
}

const cell = (status: LaneStatus, review: ReviewLane, pending: boolean,
  resolutions: ResolutionCoverage, candidate: CandidatePosition): MatrixCell => ({ status, review, pending, resolutions, candidate });

/**
 * Classify one matrix cell. A legal cell returns null; an impossible cell
 * returns the named invariant that accounts for it. The named invariants are
 * the lifecycle owners' own rules, not test inventions:
 *
 * - `resolutions-are-all-or-nothing`: validateResolutions refuses a resolution
 *   command that covers only some of the requested findings.
 * - `resolutions-define-ready-for-next-round`: reviewStatus derives the lane
 *   from the round response; a full resolution is exactly ready-for-next-round.
 * - `requested-changes-returns-the-lane-to-active`: the request-changes
 *   transition records the decision and returns the Mission to `active`.
 * - `the-pending-obligation-originates-in-the-review-lane`: the pending flag is
 *   only recorded by begin-review-preparation, which always moves the lane to
 *   review; recordReviewRound never re-flags an already-recorded round.
 * - `the-pending-obligation-defines-only-an-undecided-round`: the pending flag
 *   only changes reviewPreparationNeeded while the round awaits a reviewer.
 * - `movement-needs-a-submission`: only a row that submits (awaiting-review or
 *   ready-for-next-round) can move its candidate during submission.
 */
export function classifyMatrixCell(entry: MatrixCell): string | null {
  if (entry.resolutions === 'some') { return 'resolutions-are-all-or-nothing'; }
  if (entry.review === 'ready-for-next-round' ? entry.resolutions !== 'all' : entry.resolutions !== 'none') {
    return 'resolutions-define-ready-for-next-round';
  }
  if (entry.review === 'awaiting-implementation' && entry.status === 'review') {
    return 'requested-changes-returns-the-lane-to-active';
  }
  if (entry.pending && entry.status === 'active') { return 'the-pending-obligation-originates-in-the-review-lane'; }
  if (entry.pending && entry.review !== 'awaiting-review') { return 'the-pending-obligation-defines-only-an-undecided-round'; }
  if (entry.candidate === 'moved-during-submission'
    && entry.review !== 'awaiting-review' && entry.review !== 'ready-for-next-round') {
    return 'movement-needs-a-submission';
  }
  return null;
}

const MATRIX: readonly MatrixCell[] = (() => {
  const rows: MatrixCell[] = [];
  for (const status of ['review', 'active'] as const) {
    for (const review of ['awaiting-review', 'awaiting-implementation', 'ready-for-next-round', 'approved'] as const) {
      for (const pending of [false, true]) {
        for (const resolutions of ['none', 'some', 'all'] as const) {
          for (const candidate of ['same', 'moved', 'moved-during-submission'] as const) {
            rows.push(cell(status, review, pending, resolutions, candidate));
          }
        }
      }
    }
  }
  return rows;
})();

const legalCells = (): MatrixCell[] => MATRIX.filter(entry => classifyMatrixCell(entry) === null);

function pullRequest(slug: string) {
  return { kind: 'pull-request' as const, provider: 'forgejo' as const, id: '7', url: null,
    sourceBranch: `mission/${slug}`, targetBranch: 'main' };
}

/** Real domain transitions from a fresh round to each review lane. */
function reviewIn(slug: string, lane: ReviewLane): Review {
  const started = startReview({ change: pullRequest(slug), revision: CANDIDATE },
    REVIEWER, IMPLEMENTER, '2026-12-01T09:00:00Z', ELIGIBILITY);
  if (lane === 'awaiting-review') { return started; }
  const changed = applyReviewerCommand(started, {
    type: 'request-changes', decidedAt: '2026-12-01T10:00:00Z', comment: null, findings: FINDINGS,
  });
  if (lane === 'awaiting-implementation') { return changed; }
  if (lane === 'ready-for-next-round') {
    return applyImplementerCommand(changed, {
      type: 'submit-resolution', respondedAt: '2026-12-01T11:00:00Z', resultingRevision: REPAIRED,
      resolutions: FINDINGS.map(({ id }) => ({ findingId: id, kind: 'fixed' as const, evidence: `Fixed ${id}` })),
    });
  }
  return applyReviewerCommand(started, {
    type: 'approve', decidedAt: '2026-12-01T10:00:00Z', revision: CANDIDATE, comment: null, source: { kind: 'local' },
  });
}

/** Build one legal matrix row exclusively through real lifecycle transitions. */
async function buildMatrixRow(slug: string, entry: MatrixCell) {
  const store = inMemoryTransitionStore(fixtureMission(slug, { status: 'active', assignee: IMPLEMENTER }));
  const lifecycle = new MissionLifecycleService(store);
  let operations = 0;
  const transition = async (command: MissionCommand) => {
    const outcome = await lifecycle.transition({
      operationId: `matrix-${++operations}`, missionId: missionId(slug),
      capabilities: new Set(['mission:transition']), actor: IMPLEMENTER,
      // The lane event keys on (mission, trigger, time); every transition of a
      // row needs its own occurrence time to avoid a duplicate-key refusal.
      occurredAt: new Date(Date.parse(OCCURRED_AT) + operations * 60_000).toISOString(), command,
    });
    assert.equal(outcome.status, 'completed',
      `transition ${command.type} refused: ${outcome.status === 'failed' ? outcome.error?.message : outcome.status}`);
  };
  const saveReview = async (review: Review) => {
    const { mission, version } = await store.load();
    await store.save({ ...mission, review }, version);
  };

  if (entry.review === 'awaiting-review' && entry.pending && entry.status === 'review') {
    // The real pending obligation: preparation begins from the active lane and
    // the round is recorded by a submission that does not bind its verified
    // revision, so the obligation survives the round record.
    await transition({ type: 'begin-review-preparation' });
    await transition({ type: 'submit-for-review', gatesPassed: true,
      review: reviewIn(slug, 'awaiting-review'), reviewerEligibility: ELIGIBILITY });
    return (await store.load()).mission;
  }
  await transition({ type: 'submit-for-review', gatesPassed: true, preparedRevision: CANDIDATE,
    review: reviewIn(slug, 'awaiting-review'), reviewerEligibility: ELIGIBILITY });
  switch (entry.review) {
    case 'awaiting-review':
      if (entry.status === 'active') {
        await transition({ type: 'rebound-to-active', agent: IMPLEMENTER,
          cause: { kind: 'integration-gate-failure', gate: null }, occurredAt: OCCURRED_AT });
      }
      break;
    case 'awaiting-implementation':
      await transition({ type: 'request-changes', review: reviewIn(slug, 'awaiting-implementation') });
      break;
    case 'ready-for-next-round':
      if (entry.status === 'active') {
        await transition({ type: 'request-changes', review: reviewIn(slug, 'awaiting-implementation') });
      }
      await saveReview(reviewIn(slug, 'ready-for-next-round'));
      break;
    case 'approved':
      await transition({ type: 'approve', review: reviewIn(slug, 'approved') });
      await transition({ type: 'rebound-to-active', agent: IMPLEMENTER,
        cause: { kind: 'integration-gate-failure', gate: null }, occurredAt: OCCURRED_AT });
      if (entry.status === 'review') {
        await transition({ type: 'submit-for-review', gatesPassed: true,
          review: reviewIn(slug, 'approved'), reviewerEligibility: ELIGIBILITY });
      }
      break;
  }
  return (await store.load()).mission;
}

test('the settled submission matrix enumerates every combination exactly once (TASK-2882.02)', () => {
  assert.equal(MATRIX.length, 2 * 4 * 2 * 3 * 3);
  const seen = new Set<string>();
  for (const entry of MATRIX) {
    const key = `${entry.status}|${entry.review}|${entry.pending}|${entry.resolutions}|${entry.candidate}`;
    assert.equal(seen.has(key), false, `duplicate matrix cell ${key}`);
    seen.add(key);
    const invariant = classifyMatrixCell(entry);
    if (invariant) { continue; }
    assert.equal(entry.resolutions, entry.review === 'ready-for-next-round' ? 'all' : 'none');
  }
});

test('every legal matrix row is built by real lifecycle transitions (TASK-2882.02)', async () => {
  const legal = legalCells();
  assert.equal(legal.length, 21, 'the legal row count is part of the table contract');
  for (const entry of legal) {
    const slug = `review-start-matrix-${entry.status}-${entry.review}-${Number(entry.pending)}-${entry.resolutions}-${entry.candidate}`;
    const mission = await buildMatrixRow(slug, entry);

    assert.equal(mission.status, entry.status, `${slug}: lane`);
    assert.ok(mission.review);
    assert.equal(reviewStatus(mission.review!), entry.review, `${slug}: review status`);
    assert.equal(mission.reviewPreparationPending ?? false, entry.pending, `${slug}: pending flag`);
    assert.equal(currentReviewRound(mission.review!).subject.revision, CANDIDATE, `${slug}: reviewed candidate`);
    const preparationRequired = entry.review === 'ready-for-next-round'
      || (entry.review === 'awaiting-review' && (entry.status === 'active' || entry.pending));
    assert.equal(reviewPreparationNeeded(mission), preparationRequired, `${slug}: preparation obligation`);
  }
});

test('impossible matrix combinations are accounted for by their named invariants (TASK-2882.02)', async () => {
  // `resolutions-are-all-or-nothing`: a partial resolution command is refused by
  // the domain owner before any state can record it.
  const partial = reviewIn('review-start-matrix-invariants', 'awaiting-implementation');
  assert.throws(() => applyImplementerCommand(partial, {
    type: 'submit-resolution', respondedAt: OCCURRED_AT, resultingRevision: REPAIRED,
    resolutions: [{ findingId: FINDINGS[0].id, kind: 'fixed', evidence: 'Fixed F1' }],
  }), /Missing resolution/i);

  // `requested-changes-returns-the-lane-to-active`: the transition itself moves
  // the lane, so review/awaiting-implementation cannot be constructed.
  const store = inMemoryTransitionStore(fixtureMission('review-start-matrix-invariants', {
    status: 'review', assignee: IMPLEMENTER, review: reviewIn('review-start-matrix-invariants', 'awaiting-review'),
  }));
  const lifecycle = new MissionLifecycleService(store);
  const requested = await lifecycle.transition({ operationId: 'matrix-invariant-request', missionId: missionId('review-start-matrix-invariants'),
    capabilities: new Set(['mission:transition']), actor: IMPLEMENTER, occurredAt: OCCURRED_AT,
    command: { type: 'request-changes', review: reviewIn('review-start-matrix-invariants', 'awaiting-implementation') } });
  assert.equal(requested.status, 'completed');
  assert.equal(requested.value?.to, 'active');

  // `the-pending-obligation-originates-in-the-review-lane`: rebounding an
  // already-recorded undecided round to active never re-flags the obligation;
  // only begin-review-preparation records it, and it always enters review.
  const reboundStore = inMemoryTransitionStore(fixtureMission('review-start-matrix-rebound', {
    status: 'review', assignee: IMPLEMENTER, review: reviewIn('review-start-matrix-rebound', 'awaiting-review'),
  }));
  const rebound = await new MissionLifecycleService(reboundStore).transition({ operationId: 'matrix-invariant-rebound',
    missionId: missionId('review-start-matrix-rebound'), capabilities: new Set(['mission:transition']),
    actor: IMPLEMENTER, occurredAt: OCCURRED_AT,
    command: { type: 'rebound-to-active', agent: IMPLEMENTER, cause: { kind: 'integration-gate-failure', gate: null }, occurredAt: OCCURRED_AT } });
  assert.equal(rebound.status, 'completed');
  assert.equal(rebound.value?.to, 'active');
  assert.equal(rebound.value?.mission.reviewPreparationPending ?? false, false);

  // `the-pending-obligation-defines-only-an-undecided-round`: the flag changes
  // no obligation outside an undecided round.
  for (const lane of ['awaiting-implementation', 'ready-for-next-round', 'approved'] as const) {
    const without = await buildMatrixRow(`review-start-matrix-pending-${lane}`,
      cell(lane === 'ready-for-next-round' ? 'review' : 'active', lane, false, lane === 'ready-for-next-round' ? 'all' : 'none', 'same'));
    const withFlag = { ...without, reviewPreparationPending: true as const };
    assert.equal(reviewPreparationNeeded(withFlag), reviewPreparationNeeded(without), `${lane}: the pending flag is inert`);
  }
});

test('the real verifyPreparedRound guard refuses truly unsubmitted rounds and admits a submitted one (TASK-2882.02)', async () => {
  const guardFor = async (slug: string, build: () => Promise<Awaited<ReturnType<typeof buildMatrixRow>>>) => {
    const mission = await build();
    const store = inMemoryTransitionStore(mission);
    const errors: string[] = [];
    const result = await persistReviewingRound(slug, new ReviewState(slug, { reviewer: REVIEWER, implementer: IMPLEMENTER }),
      { worktree: `/fixture/${slug}`, log: () => {}, error: message => { errors.push(message); }, missionStore: store });
    return { result, errors, store };
  };

  // Pending obligation: preparation has begun but nothing was submitted.
  const pending = await guardFor('review-start-matrix-guard-pending', () => buildMatrixRow('review-start-matrix-guard-pending',
    cell('review', 'awaiting-review', true, 'none', 'same')));
  assert.equal(pending.result.ok, false);
  assert.match(pending.errors.join('\n'), /Review preparation must submit the current round for review-start-matrix-guard-pending before reviewer setup\./);

  // Ready-for-next-round: the resolved response still owes its submission.
  const resolved = await guardFor('review-start-matrix-guard-resolved', () => buildMatrixRow('review-start-matrix-guard-resolved',
    cell('review', 'ready-for-next-round', false, 'all', 'same')));
  assert.equal(resolved.result.ok, false);
  assert.match(resolved.errors.join('\n'), /must submit the current round/);

  // The active lane never opens reviewer setup through this guard.
  const active = await guardFor('review-start-matrix-guard-active', () => buildMatrixRow('review-start-matrix-guard-active',
    cell('active', 'awaiting-implementation', false, 'none', 'same')));
  assert.equal(active.result.ok, false);

  // A submitted awaiting-review round on the review lane opens normally.
  const submitted = await guardFor('review-start-matrix-guard-submitted', () => buildMatrixRow('review-start-matrix-guard-submitted',
    cell('review', 'awaiting-review', false, 'none', 'same')));
  assert.equal(submitted.result.ok, true, submitted.errors.join('\n'));
  const opened = (await submitted.store.load()).mission;
  assert.equal(currentReviewRound(opened.review!).phase, 'reviewing');
});
// ---------------------------------------------------------------------------
// CP-2: entry parity (TASK-2882.02). Every legal row runs through the
// existing entries — plain review, continue, submit-only, the active path,
// dry-run, the status read, the Board route and the lead/Board-Resume
// admission — and the matrix asserts one admission disposition per row with
// entry-specific effects: read modes perform zero writes, submit-only stops
// after its submission, and non-admitted routes identify their prerequisite.
// ---------------------------------------------------------------------------
/** The settled-candidate fixture the loop entries see: real store, real lifecycle, doubled mechanisms. */
async function entryFixture(slug: string, entry: MatrixCell, options: { headReadFails?: boolean } = {}) {
  const mission = await buildMatrixRow(slug, entry);
  const store = inMemoryTransitionStore(mission);
  const lifecycle = new MissionLifecycleService(store);
  const worktree = `/fixture/${slug}`;
  // The candidate position is a checkout fact the entries see, not a lifecycle
  // fact. 'same' keeps the branch on the recorded subject (the resolved
  // candidate for settled rows); 'moved' puts the branch on an unrelated
  // revision; 'moved-during-submission' moves the branch after the submission's
  // read has bound its revision, so the durable write keeps the read revision.
  const base = entry.review === 'ready-for-next-round' ? String(REPAIRED) : String(CANDIDATE);
  // moved-during-submission lands the branch move while a submission reads the
  // checkout: the submission's capture keeps the revision it read and the durable
  // write binds it, while every later read (entries, coverage) sees the moved branch.
  let head = entry.candidate === 'moved' ? String(MOVED) : base;
  const movesDuringSubmission = entry.candidate === 'moved-during-submission';
  let moved = false;
  const nextHead = () => {
    const value = head;
    if (movesDuringSubmission && !moved) { moved = true; head = String(MOVED_DURING); }
    return value;
  };
  const currentHead = () => head;
  const checkout = { get head() { return currentHead(); }, publication: pullRequest(slug) };
  const changeIdentity = {
    branchHead: () => checkout.head, changeIdentity: (revision: string) => revision,
    sameReviewedChange: (from: string, to: string) => to === base,
  };
  const order: string[] = [];
  const submit = () => submitFixtureReview({ store, lifecycle, slug, worktree,
    revision: options.headReadFails ? '' : nextHead(), submittedPr: checkout.publication, changeIdentity,
    reviewer: REVIEWER, implementer: String(IMPLEMENTER), occurredAt: OCCURRED_AT });
  const fake = fakeReviewLoopPorts({
    slug, missionStore: store, lifecycle, provider: { openPullRequest: () => checkout.publication },
    stateport: {
      read: () => readReviewState(slug, worktree, store),
      persist: async state => { await writeReviewState(slug, state, worktree, { missionStore: store }); },
      openRound: async state => {
        order.push(`open:${state.round}`);
        return (await persistReviewingRound(slug, state, { worktree, missionStore: store,
          log: fake.ports.output.log, error: fake.ports.output.error })).ok;
      },
    },
    reviewPreparation: { reviewPreparation: async () => { order.push('submit'); return await submit(); } },
    preReview: {
      head: () => checkout.head, sameReviewedChange: changeIdentity.sameReviewedChange,
      approvalCoverage: review => missionApprovalCoverage(review, changeIdentity),
    },
    agents: { launch: async launch => {
      order.push(`dispatch:${launch.role}`);
      return { agent: launch.agent };
    } },
    artifacts: { consumeReviewer: async () => ({ consumed: true, ok: true, reviewState: 'APPROVED' }) },
  });
  return { slug, store, lifecycle, fake, order, submit, checkout, options };
}

const LOOP = { actionLimit: 40 };

test('the mutating entries reach one admission disposition per matrix row with entry-specific effects (TASK-2882.02)', async () => {
  for (const entry of legalCells()) {
    const slug = `review-start-parity-${entry.status}-${entry.review}-${Number(entry.pending)}-${entry.candidate}`;

    // Plain review entry.
    const plain = await entryFixture(slug, entry);
    const before = { mission: plain.store.mission() };
    await runReviewLoop({ slug }, plain.fake.ports);

    // Continue entry: the same admission disposition as the plain review.
    const continued = await entryFixture(slug, entry);
    await runReviewLoop({ slug, isContinue: true }, continued.fake.ports);

    if (entry.review === 'ready-for-next-round') {
      if (entry.status === 'review' && entry.candidate === 'moved') {
        // The review-lane handoff checks the resolved candidate: the moved checkout
        // is refused by name and no successor is submitted or opened.
        for (const run of [plain, continued]) {
          assert.deepEqual(run.order, ['submit'], `${slug}: ${run.fake.errors.join('\n')}`);
          assert.deepEqual(run.fake.exits, [1]);
          assert.match(run.fake.errors.join('\n'), new RegExp(`expected resolved candidate ${REPAIRED}, but the checkout is now ${MOVED}`));
          assert.deepEqual(run.store.mission().review!.rounds.map(round => round.number), [1], `${slug}: no successor round`);
          assert.deepEqual(run.fake.launches, [], `${slug}: nothing launches`);
        }
        continue;
      }
      if (entry.candidate === 'moved-during-submission') {
        // The branch moved while the submission ran: the durable successor keeps
        // the revision the submission read, and the entry then stops at the moved
        // checkout instead of opening the round or launching over the move.
        for (const run of [plain, continued]) {
          assert.deepEqual(run.order, ['submit'], `${slug}: ${run.fake.errors.join('\n')}`);
          assert.deepEqual(run.fake.exits, [1]);
          assert.match(run.fake.errors.join('\n'), new RegExp(`expected resolved candidate ${REPAIRED}, but the checkout is now ${MOVED_DURING}`));
          const review = run.store.mission().review!;
          assert.deepEqual(review.rounds.map(round => round.number), [1, 2], `${slug}: the successor was recorded`);
          assert.equal(currentReviewRound(review).subject.revision, REPAIRED, `${slug}: the write kept the read revision`);
          assert.equal(run.checkout.head, String(MOVED_DURING), `${slug}: the branch moved during the submission`);
          assert.deepEqual(run.fake.launches, [], `${slug}: nothing launches over the move`);
        }
        continue;
      }
      // The settled successor submits once and opens exactly one next round. The
      // active lane submits without a resolved-candidate handoff, so its successor
      // binds the moved head; the review lane binds the resolved candidate.
      const expectedSubject = entry.status === 'active' && entry.candidate === 'moved' ? MOVED : REPAIRED;
      for (const run of [plain, continued]) {
        assert.equal(run.order.filter(step => step === 'submit').length, 1, `${slug}: one submission`);
        assert.deepEqual(run.order, ['submit', 'open:2', 'dispatch:reviewer'], `${slug}: ${run.fake.errors.join('\n')}`);
        const review = run.store.mission().review!;
        assert.deepEqual(review.rounds.map(round => round.number), [1, 2], `${slug}: one next round`);
        assert.equal(currentReviewRound(review).subject.revision, expectedSubject, `${slug}: reviewed revision`);
        assert.equal(run.fake.launches.length, 1, `${slug}: the reviewer launches once`);
        assert.equal(run.store.mission().reviewPreparationPending ?? false, false);
      }
      continue;
    }
    if (entry.review === 'awaiting-review') {
      for (const run of [plain, continued]) {
        assert.equal(run.store.mission().review!.rounds.length, 1, `${slug}: no duplicate round`);
        if (entry.candidate === 'moved') {
          // A moved checkout never blocks the resubmission of the recorded round.
          assert.equal(run.checkout.head, String(MOVED), `${slug}: the branch moved`);
        } else if (entry.candidate === 'moved-during-submission' && run.order.includes('submit')) {
          assert.equal(run.checkout.head, String(MOVED_DURING), `${slug}: the branch moved during the submission`);
        }
        if (entry.pending) {
          // The recorded obligation submits the same round once and clears.
          assert.deepEqual(run.order, ['submit', 'open:1', 'dispatch:reviewer'], `${slug}: ${run.fake.errors.join('\n')}`);
          assert.equal(run.store.mission().reviewPreparationPending ?? false, false, `${slug}: the obligation clears`);
        } else if (entry.status === 'review') {
          // The round is already submitted and the PR exists: preparation is skipped.
          assert.deepEqual(run.order, ['open:1', 'dispatch:reviewer'], `${slug}: ${run.fake.errors.join('\n')}`);
        } else if (entry.status === 'active') {
          if (run === plain) {
            // The active lane never opens reviewer setup: the guard names the prerequisite.
            assert.deepEqual(run.order, ['open:1'], `${slug}: ${run.fake.errors.join('\n')}`);
            assert.deepEqual(run.fake.exits, [1]);
            assert.match(run.fake.errors.join('\n'), /must submit the current round/);
            assert.deepEqual(run.fake.launches, []);
          } else {
            // Continue carries the preparation obligation even from the active lane.
            assert.deepEqual(run.order, ['submit', 'open:1', 'dispatch:reviewer'], `${slug}: ${run.fake.errors.join('\n')}`);
            assert.equal(run.store.mission().status, 'review', `${slug}: the lane returns to review`);
          }
        }
      }
      continue;
    }
    if (entry.review === 'awaiting-implementation') {
      // No submission is attempted: the entry takes the implementer repair turn.
      for (const run of [plain, continued]) {
        assert.equal(run.order.filter(step => step === 'submit').length, 0, `${slug}: no submission happens`);
        assert.deepEqual(run.order, ['dispatch:implementer'], `${slug}: the implementer repair turn runs`);
        assert.equal(run.fake.launches.filter(launch => launch.role === 'reviewer').length, 0, `${slug}: no reviewer launches`);
        assert.deepEqual(run.store.mission().review, before.mission.review);
      }
      continue;
    }
    if (entry.candidate === 'moved') {
      // The branch moved off the approved revision: the automatic entries stand
      // down for a direct operator review instead of relaunching over the
      // unrelated candidate, whatever the lane.
      for (const run of [plain, continued]) {
        assert.deepEqual(run.order, [], `${slug}: ${run.fake.errors.join('\n')}`);
        assert.deepEqual(run.fake.exits, [1]);
        assert.match(run.fake.errors.join('\n'), new RegExp(`Stale approval recovery for ${slug} is waiting for a direct operator review of approved round 1`));
        assert.deepEqual(run.store.mission().review, before.mission.review, `${slug}: the approval stands`);
        assert.deepEqual(run.fake.launches, [], `${slug}: no reviewer relaunch`);
      }
      continue;
    }
    if (entry.status === 'active') {
      // Verification resumed from active submits the recorded approval once.
      for (const run of [plain, continued]) {
        assert.deepEqual(run.order, ['submit'], `${slug}: ${run.fake.errors.join('\n')}`);
        assert.equal(run.store.mission().status, 'review', `${slug}: the lane returns to review`);
      }
    } else {
      // Approved on the review lane: the recorded approval is never resubmitted.
      for (const run of [plain, continued]) {
        assert.deepEqual(run.order, [], `${slug}: ${run.fake.errors.join('\n')}`);
        assert.deepEqual(run.store.mission().review, before.mission.review, `${slug}: the approval stands`);
      }
    }
    for (const run of [plain, continued]) {
      assert.deepEqual(run.fake.launches.filter(launch => launch.role === 'reviewer'), [], `${slug}: no reviewer relaunch`);
    }
  }
});

test('the active path and submit-only entry keep their entry-specific stop points (TASK-2882.02)', async () => {
  for (const entry of legalCells()) {
    const slug = `review-start-active-${entry.status}-${entry.review}-${Number(entry.pending)}-${entry.candidate}`;
    if (entry.review === 'ready-for-next-round') {
      const active = await entryFixture(slug, entry);
      await runReviewLoop({ slug, skipReviewPreparation: true }, active.fake.ports);
      if (entry.status === 'review' && entry.candidate === 'moved') {
        // The active path still reaches the submission, and the review-lane handoff
        // stops it with the same named candidate refusal.
        assert.deepEqual(active.order, ['submit'], `${slug}: ${active.fake.errors.join('\n')}`);
        assert.deepEqual(active.fake.exits, [1]);
        assert.match(active.fake.errors.join('\n'), new RegExp(`expected resolved candidate ${REPAIRED}`));
        continue;
      }
      if (entry.candidate === 'moved-during-submission') {
        // The successor is recorded against the read revision, and the active path
        // then stops at the checkout that moved during the submission.
        assert.deepEqual(active.order, ['submit'], `${slug}: ${active.fake.errors.join('\n')}`);
        assert.deepEqual(active.fake.exits, [1]);
        assert.match(active.fake.errors.join('\n'), new RegExp(`expected resolved candidate ${REPAIRED}, but the checkout is now ${MOVED_DURING}`));
        assert.equal(currentReviewRound(active.store.mission().review!).subject.revision, REPAIRED);
        assert.deepEqual(active.fake.launches, []);
        continue;
      }
      assert.equal(active.order.filter(step => step === 'submit').length, 1, `${slug}: the settled successor still submits`);
      assert.deepEqual(active.order.slice(1), ['open:2', 'dispatch:reviewer'], `${slug}: ${active.fake.errors.join('\n')}`);
      // The active lane binds its successor to the checkout it submitted: the moved
      // head for a moved candidate, the resolved candidate otherwise.
      assert.equal(currentReviewRound(active.store.mission().review!).subject.revision,
        entry.status === 'active' && entry.candidate === 'moved' ? MOVED : REPAIRED, `${slug}: successor subject`);
    }
    if (entry.review !== 'ready-for-next-round' && entry.review !== 'awaiting-review') { continue; }

    // Submit-only stops after its submission: no round opens and nothing launches.
    const submitOnly = await entryFixture(slug, entry);
    const result = await submitOnly.submit();
    if (entry.status === 'review' && entry.review === 'ready-for-next-round' && entry.candidate === 'moved') {
      // The review-lane handoff refuses the moved checkout before any durable write.
      assert.equal(result.ok, false, `${slug}: the moved checkout is refused`);
      assert.match(result.error ?? '', new RegExp(`expected resolved candidate ${REPAIRED}`), `${slug}: the refusal names the candidate`);
      assert.equal(submitOnly.store.mission().review!.rounds.length, 1, `${slug}: no successor round`);
      assert.equal(submitOnly.fake.launches.length, 0, `${slug}: submit-only launches nothing`);
      continue;
    }
    assert.deepEqual(result, { ok: true }, `${slug}: ${result.error}`);
    assert.equal(submitOnly.fake.launches.length, 0, `${slug}: submit-only launches nothing`);
    const review = submitOnly.store.mission().review!;
    if (entry.review === 'ready-for-next-round') {
      assert.equal(review.rounds.length, 2, `${slug}: the successor is recorded`);
      // The active lane binds its successor to the moved head; the review lane to
      // the resolved candidate (or the read revision for moved-during rows).
      assert.equal(currentReviewRound(review).subject.revision,
        entry.status === 'active' && entry.candidate === 'moved' ? MOVED : REPAIRED, `${slug}: successor subject`);
    } else {
      assert.equal(review.rounds.length, 1, `${slug}: the recorded round is not duplicated`);
      assert.equal(submitOnly.store.mission().reviewPreparationPending ?? false, false, `${slug}: the obligation clears`);
    }
  }
});

test('read-mode entries perform zero writes for every matrix row (TASK-2882.02)', async () => {
  for (const entry of legalCells()) {
    const slug = `review-start-read-${entry.status}-${entry.review}-${Number(entry.pending)}-${entry.candidate}`;
    const fixture = await entryFixture(slug, entry);
    const before = await fixture.store.load();

    await runReviewLoop({ slug, isContinue: true, dryRun: true }, fixture.fake.ports);
    const dryRun = await fixture.store.load();
    assert.deepEqual(dryRun.mission, before.mission, `${slug}: dry-run leaves the Mission untouched`);
    assert.equal(dryRun.version, before.version, `${slug}: dry-run performs no store write`);
    assert.deepEqual(fixture.order, [], `${slug}: dry-run performs no effect`);
    assert.deepEqual(fixture.fake.launches, [], `${slug}: dry-run launches nothing`);

    const status = await readReviewState(slug, `/fixture/${slug}`, fixture.store);
    const after = await fixture.store.load();
    assert.deepEqual(after.mission, before.mission, `${slug}: the status read leaves the Mission untouched`);
    assert.equal(after.version, before.version, `${slug}: the status read performs no store write`);
    assert.equal(status?.round ?? null, currentReviewRound(before.mission.review!).number, `${slug}: the status reads the recorded round`);
  }
});

test('the Board route executes the submission once and names its prerequisite when unconfigured (TASK-2882.02)', async () => {
  for (const entry of legalCells()) {
    const slug = `review-start-board-${entry.status}-${entry.review}-${Number(entry.pending)}-${entry.candidate}`;
    const fixture = await entryFixture(slug, entry);

    const controller = new BoardCommandController(makeExecutePorts().ports, undefined, {
      reviewPreparationWorkflow: { executeForSlug: async target => {
        assert.equal(target, slug);
        const result = await fixture.submit();
        if (!result.ok) { throw new Error(result.error); }
      } },
    }, undefined, fixture.store);
    const dispatched = await controller.dispatch(boardCommandRequest({
      actor: 'board', kind: 'review:submit', missionId: slug, missionStatusAtRequest: fixture.store.mission().status,
    }));
    if (entry.review === 'awaiting-implementation') {
      // The Board route is not admitted: the refusal names the resolution prerequisite.
      assert.equal(dispatched.status, 'failed', `${slug}: the refusal is reported`);
      assert.match(dispatched.error?.message ?? '', /awaiting an implementer resolution/, `${slug}: the refusal names the prerequisite`);
    } else if (entry.status === 'review' && entry.review === 'ready-for-next-round' && entry.candidate === 'moved') {
      // The Board submission is refused by the same review-lane handoff.
      assert.equal(dispatched.status, 'failed', `${slug}: the refusal is reported`);
      assert.match(dispatched.error?.message ?? '', new RegExp(`expected resolved candidate ${REPAIRED}`), `${slug}: the refusal names the moved candidate`);
    } else {
      assert.equal(dispatched.status, 'completed', `${slug}: ${dispatched.status === 'failed' ? dispatched.error?.message : dispatched.status}`);
    }
    assert.equal(fixture.fake.launches.length, 0, `${slug}: the Board route starts no reviewer`);

    const unconfigured = new BoardCommandController(makeExecutePorts().ports);
    const refused = await unconfigured.dispatch(boardCommandRequest({
      actor: 'board', kind: 'review:submit', missionId: slug,
    }));
    assert.equal(refused.status, 'rejected', `${slug}: the unconfigured Board route is not admitted`);
    assert.match(refused.error?.message ?? '', /no review workflow is configured/, `${slug}: the refusal names the prerequisite`);
  }
});

test('lead and Board-Resume admissions match the workflow policy for every matrix row (TASK-2882.02)', async () => {
  let operations = 0;
  for (const entry of legalCells()) {
    const slug = `review-start-lead-${entry.status}-${entry.review}-${Number(entry.pending)}-${entry.candidate}`;
    const mission = await buildMatrixRow(slug, entry);
    assert.equal(workflowEligible('review:submit', mission, 'enter'), true, `${slug}: the policy admits every legal row`);

    const workflow = workflowOperationFixture();
    workflow.missions.set(slug, mission);
    const lead = await workflow.service.admit(boardCommandRequest({
      actor: 'automation', activityActor: 'lead', kind: 'review:submit', missionId: slug,
      invocation: { command: 'review', args: [slug] },
    }));
    assert.equal(lead.status, 'accepted', `${slug}: lead admission ${lead.status === 'failed' ? lead.error?.message : lead.status}`);
    assert.equal(lead.status === 'accepted' && lead.operation.command, 'review:submit');

    // A competing coordinator cannot admit a second workflow for the same mission.
    const competing = await workflow.service.admit(boardCommandRequest({
      actor: 'board', kind: 'review:submit', missionId: slug,
      invocation: { command: 'review', args: [slug] },
    }));
    assert.equal(competing.status, 'failed', `${slug}: the competing admission is refused`);
    assert.match(competing.error?.message ?? '', /Workflow \S+ \(accepted\) owns this mission/);
    operations += 1;
  }
  assert.equal(operations, legalCells().length);
});

test('repeated, racing and interrupted submissions leave a single next round for every submitting row (TASK-2882.02)', async () => {
  for (const entry of legalCells()) {
    if (entry.review !== 'ready-for-next-round' && entry.review !== 'awaiting-review') { continue; }
    if (entry.status === 'review' && entry.review === 'ready-for-next-round' && entry.candidate === 'moved') {
      // The review-lane handoff refuses the moved checkout before any write;
      // the parity test owns that disposition.
      continue;
    }
    const slug = `review-start-resubmit-${entry.status}-${entry.review}-${Number(entry.pending)}-${entry.candidate}`;
    const expectedRounds = entry.review === 'ready-for-next-round' ? 2 : 1;

    // Repeated submit: the second submission is a no-op against the durable record,
    // unless the branch moved during the first one, which the review-lane handoff
    // then refuses by name.
    const repeated = await entryFixture(slug, entry);
    assert.deepEqual(await repeated.submit(), { ok: true }, `${slug}: the first submission commits`);
    const again = await repeated.submit();
    if (entry.review === 'ready-for-next-round' && entry.candidate === 'moved-during-submission') {
      assert.equal(again.ok, false, `${slug}: the moved checkout is refused`);
      assert.match(again.error ?? '', new RegExp(`expected resolved candidate ${REPAIRED}`), `${slug}: the refusal names the candidate`);
    } else {
      assert.deepEqual(again, { ok: true }, `${slug}: the repeated submission is a no-op`);
    }
    assert.equal(repeated.store.mission().review!.rounds.length, expectedRounds, `${slug}: a single next round`);
    assert.equal(repeated.fake.launches.length, 0, `${slug}: the submission launches nothing`);

    // Racing coordinators: concurrent submissions reconcile on the durable write;
    // a coordinator that reads the moved checkout is refused by name.
    const racing = await entryFixture(slug, entry);
    const results = await Promise.all([racing.submit(), racing.submit()]);
    assert.ok(results.some(result => result.ok), `${slug}: one coordinator commits the submission`);
    for (const result of results.filter(candidate => !candidate.ok)) {
      assert.match(result.error ?? '', /expected resolved candidate|Mission state transition failed/, `${slug}: the rival submission names its refusal`);
    }
    assert.equal(racing.store.mission().review!.rounds.length, expectedRounds, `${slug}: no duplicate round`);
    assert.equal(racing.fake.launches.length, 0, `${slug}: the racing submissions launch nothing`);

    // An interrupted submit before its durable write opens no round; the retry
    // submits exactly once and the selected work type launches exactly once.
    const interrupted = await entryFixture(slug, entry, { headReadFails: true });
    const refused = await interrupted.submit();
    assert.equal(refused.ok, false, `${slug}: the unreadable checkout stops the submission`);
    assert.match(refused.error ?? '', /Cannot capture the HEAD commit/, `${slug}: the refusal names the checkout`);
    assert.equal(interrupted.store.mission().review!.rounds.length, 1, `${slug}: the interrupted write opens no round`);
    interrupted.options.headReadFails = false;
    await runReviewLoop({ slug, ...LOOP }, interrupted.fake.ports);
    assert.equal(interrupted.store.mission().review!.rounds.length, expectedRounds, `${slug}: the retry opens the single next round`);
    assert.ok(interrupted.fake.launches.length <= 1, `${slug}: the work type launches at most once`);
  }
});

test('a recorded branch move keeps an earlier approval from covering an unrelated candidate (TASK-2882.02)', async () => {
  const slug = 'review-start-stale-approval';
  const mission = await buildMatrixRow(slug, cell('active', 'approved', false, 'none', 'moved'));
  const superseded = recordApprovalSuperseded(mission.review!, {
    supersededAt: '2026-12-03T09:00:00Z', supersedingRevision: 'unrelated-candidate', recordedBy: 'px rebase',
  });
  const store = inMemoryTransitionStore({ ...mission, review: superseded });
  const lifecycle = new MissionLifecycleService(store);
  const fake = fakeReviewLoopPorts({ slug, missionStore: store, lifecycle,
    reviewPreparation: { reviewPreparation: async () => assert.fail('a stale approval cannot re-enter preparation') } });

  await runReviewLoop({ slug, actionLimit: 40 }, fake.ports);

  assert.deepEqual(fake.exits, [1]);
  assert.match(fake.errors.join('\n'), new RegExp(`Stale approval recovery for ${slug} is waiting for a direct operator review of approved round 1`));
  assert.deepEqual(fake.launches, [], 'the automatic entry never relaunches over the unrelated candidate');
  const after = await store.load();
  assert.equal(reviewStatus(after.mission.review!), 'approved', 'the automatic entry leaves the approval effective');
  assert.equal(currentReviewRound(after.mission.review!).decision?.revision, CANDIDATE);
});
