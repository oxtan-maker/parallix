import { webProjection } from '../../../fixtures/web-projection.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { COMMANDS_PATH, loadMissionDetail, loadSnapshot, sendCommand, SNAPSHOT_PATH } from '../../../../web/src/board-data.js';
import { toWebBoardSnapshot, toWebMissionDetail, validateWebBoardSnapshot, WEB_TRANSPORT_VERSION } from '../../../../src/interfaces/web/transport.js';
import { projectMissionCard } from '../../../../src/application/projections/mission-board.js';
import { makeCard, makeJevReviewCard, makeProjection } from '../../../fixtures/board-projection.js';
import { fixtureMission } from '../../../fixtures/mission-builders.js';

const validSnapshot = (): unknown => JSON.parse(JSON.stringify(webProjection.snapshot(makeProjection())));

interface Call { readonly url: string; readonly method: string | undefined; readonly body: string | null }

/** Swap the global fetch for one scripted response, recording every call. */
async function withFetch<T>(
  impl: (url: string) => Promise<Response> | Response,
  body: (calls: Call[]) => Promise<T>,
): Promise<T> {
  const calls: Call[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method, body: typeof init?.body === 'string' ? init.body : null });
    return impl(String(input));
  }) as typeof fetch;
  try {
    return await body(calls);
  } finally {
    globalThis.fetch = original;
  }
}

const jsonResponse = (payload: unknown, status = 200): Response =>
  new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });

test('a validated snapshot response becomes the ready state', async () => {
  const state = await withFetch(() => jsonResponse(validSnapshot()), async () => loadSnapshot());
  assert.equal(state.kind, 'ready');
});

type MissionCardFacts = Parameters<typeof projectMissionCard>[1];

/**
 * Producer facts as the pre-removal (parent) commit emitted them. The card
 * projection must never carry gateNote onto the wire again, so the regression
 * feeds the legacy shape through a typed variable instead of an excess
 * property on the current facts type.
 */
type LegacyGateNoteFacts = Omit<MissionCardFacts, 'gateNote'> & { readonly gateNote?: string | null };

test('a gate-less repository snapshot renders every card with no gate note (PX-0110)', async () => {
  // The real card projection for a repository whose integration gates are empty
  // settles its gate as passed from the empty-plan proof; the wire must carry
  // that ordinary state and no gate note, and loadSnapshot must accept it.
  const legacyFacts: LegacyGateNoteFacts = {
    latestGate: 'passed', gateNote: 'no gates configured',
    reviewApproval: null, currentWork: null, blockingReason: null, flags: [],
  };
  const card = projectMissionCard(fixtureMission('task-no-gates', { status: 'integration' }), legacyFacts);
  const snapshot = webProjection.snapshot(makeProjection({ integration: [card] }));
  const state = await withFetch(() => jsonResponse(snapshot), async () => loadSnapshot());
  assert.equal(state.kind, 'ready', JSON.stringify(state));
  if (state.kind !== 'ready') { return; }
  const cards = state.snapshot.stages.flatMap(stage => stage.cards);
  const rendered = cards.find(entry => entry.id === card.id);
  assert.ok(rendered, 'the gate-less repository card renders');
  assert.equal(rendered?.gate, 'passed');
  assert.doesNotMatch(JSON.stringify(snapshot), /gateNote/, 'the wire carries no gate note');
});

test('web transport carries shared review progress without deriving UI policy (PX-0046.06)', () => {
  const reviewProgress = {
    round: 2, revision: 'head-2', mode: 'two-independent', selected: ['claude', 'custom'], independentAvailable: 2, requiredApprovals: 2,
    unavailable: [], degradedReason: null,
    reviewers: [
      { reviewer: 'claude', reviewerLabel: '1/2 claude', runId: 'review-claude-a1-run', runLabel: 'review-claude-a1-run', state: 'running', outcome: null, status: null, blocker: null },
      { reviewer: 'custom', reviewerLabel: '2/2 custom', runId: null, runLabel: 'review-r2-2-custom', state: 'queued', outcome: null, status: null, blocker: null },
    ], blockers: [], nextAction: 'Wait for 2 reviewer outcomes.',
  };
  const card = makeCard({ lane: 'review', status: 'review', reviewRound: 2, reviewPhase: 'reviewing', reviewProgress } as never);
  const payload = webProjection.snapshot(makeProjection({ review: [card] }));
  const wire = payload.stages.find(stage => stage.lane === 'review')!.cards[0];
  assert.deepEqual((wire as unknown as { reviewProgress: unknown }).reviewProgress, reviewProgress);
  assert.equal(validateWebBoardSnapshot(JSON.parse(JSON.stringify(payload))).ok, true);
});

test('a joint Jev review survives the web snapshot and preserves the other cards (PX-0078.01 F19)', async () => {
  const card = makeJevReviewCard();
  const other = makeCard();
  const snapshot = webProjection.snapshot(makeProjection({ review: [card], active: [other] }));
  const fromServer = async (payload: unknown) => withFetch(() => jsonResponse(payload), loadSnapshot);
  const state = await fromServer(snapshot);
  assert.equal(state.kind, 'ready', JSON.stringify(state));
  if (state.kind !== 'ready') { return; }
  const cards = state.snapshot.stages.flatMap(stage => stage.cards);
  assert.ok(cards.some(entry => entry.id === other.id));
  const progress = cards.find(entry => entry.id === card.id)?.reviewProgress;
  assert.deepEqual(progress?.classifierContribution, card.reviewProgress?.classifierContribution);
  assert.equal(progress?.classifierContribution?.replacedReviewer, 'vibe');
  assert.deepEqual(progress?.reviewers.map(entry => entry.reviewer), ['claude']);

  const malformed = JSON.parse(JSON.stringify(snapshot));
  const invalid = malformed.stages.find((stage: { lane: string }) => stage.lane === 'review').cards[0].reviewProgress.classifierContribution;
  invalid.replacedReviewer = 123;
  invalid.source.decisionId = null;
  const rejected = await fromServer(malformed);
  assert.equal(rejected.kind, 'malformed');
  if (rejected.kind !== 'malformed') { return; }
  assert.match(rejected.problems.join('\n'), /classifierContribution\.replacedReviewer/);
  assert.match(rejected.problems.join('\n'), /classifierContribution\.source/);
});

test('the client reads the snapshot path exactly once with no mutating method', async () => {
  const calls = await withFetch(
    () => jsonResponse(validSnapshot()),
    async (recorded) => { await loadSnapshot(); return recorded; },
  );
  assert.deepEqual(calls.map((call) => call.url), [SNAPSHOT_PATH]);
  assert.deepEqual(calls.map((call) => call.method), [undefined]);
});

test('a non-ok snapshot response becomes an explicit request-failure state', async () => {
  const state = await withFetch(
    () => new Response('{}', { status: 503, statusText: 'Service Unavailable' }),
    async () => loadSnapshot(),
  );
  assert.equal(state.kind, 'request-failed');
  assert.match(state.kind === 'request-failed' ? state.detail : '', /503/);
});

test('a transport-level network error becomes an explicit request-failure state', async () => {
  const state = await withFetch(
    () => { throw new Error('connection refused'); },
    async () => loadSnapshot(),
  );
  assert.equal(state.kind, 'request-failed');
  assert.match(state.kind === 'request-failed' ? state.detail : '', /connection refused/);
});

test('a response body that is not JSON becomes an explicit malformed state', async () => {
  const state = await withFetch(
    () => new Response('<html>not json</html>', { status: 200 }),
    async () => loadSnapshot(),
  );
  assert.equal(state.kind, 'malformed');
  assert.match(state.kind === 'malformed' ? state.problems.join(' ') : '', /not JSON/);
});

test('a contract-violating payload becomes an explicit malformed state carrying the problems', async () => {
  const broken = { ...(validSnapshot() as Record<string, unknown>), stages: 'six' };
  const state = await withFetch(() => jsonResponse(broken), async () => loadSnapshot());
  assert.equal(state.kind, 'malformed');
  assert.ok((state.kind === 'malformed' ? state.problems : []).some((p) => p.includes('stages')));
});

test('an unsupported transport version becomes an explicit incompatible state, not a malformed one', async () => {
  const future = { ...(validSnapshot() as Record<string, unknown>), transportVersion: WEB_TRANSPORT_VERSION + 1 };
  const state = await withFetch(() => jsonResponse(future), async () => loadSnapshot());
  assert.equal(state.kind, 'incompatible');
  if (state.kind === 'incompatible') {
    assert.equal(state.received, WEB_TRANSPORT_VERSION + 1);
    assert.deepEqual([...state.supported], [WEB_TRANSPORT_VERSION]);
  }
});

test('no settled snapshot state is the loading state', async () => {
  const state = await withFetch(() => jsonResponse(validSnapshot()), async () => loadSnapshot());
  assert.notEqual(state.kind as string, 'loading');
});

test('deferred mission detail must describe the rendered projection revision (PX-0058.04)', async () => {
  const projection = makeProjection({ active: [makeCard()] });
  const snapshot = toWebBoardSnapshot(projection, {
    state: 'fresh', revision: 'snapshot-revision', refreshedAt: '2026-11-12T00:00:00.000Z', reason: null,
  });
  const detail = toWebMissionDetail(projection, projection.stages.find(stage => stage.lane === 'active')!.cards[0].id, {
    state: 'fresh', revision: 'later-revision', refreshedAt: '2026-11-12T00:00:01.000Z', reason: null,
  });
  await withFetch(() => jsonResponse(detail), async () => {
    await assert.rejects(loadMissionDetail(detail.missionId, snapshot.freshness.revision),
      /detail describes projection later-revision, while the board shows snapshot-revision/);
  });
  const matching = { ...detail, freshness: snapshot.freshness };
  const loaded = await withFetch(() => jsonResponse(matching), async () =>
    loadMissionDetail(detail.missionId, snapshot.freshness.revision));
  assert.equal(loaded.freshness.revision, 'snapshot-revision');
});

test('the command client sends one typed request to the guarded route', async () => {
  const originalDocument = globalThis.document;
  Object.defineProperty(globalThis, 'document', { configurable: true, value: undefined });
  try {
    const calls = await withFetch(
      () => jsonResponse({ kind: 'command-result', transportVersion: WEB_TRANSPORT_VERSION, status: 'completed', error: null, durableEvidence: [] }),
      async recorded => {
        await sendCommand({ missionId: 'task-2433', kind: 'active:execute', missionStatusAtRequest: 'active' });
        return recorded;
      },
    );
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], {
      url: COMMANDS_PATH,
      method: 'POST',
      body: JSON.stringify({ missionId: 'task-2433', kind: 'active:execute', missionStatusAtRequest: 'active' }),
    });
  } finally {
    Object.defineProperty(globalThis, 'document', { configurable: true, value: originalDocument });
  }
});
