import { SqliteExecutionActivityStore } from '../../../src/adapters/sqlite/execution-activity-store.js';
import { resolveCanonicalRepositoryId } from '../../../src/adapters/git/repository-identity.js';
import fs from 'node:fs';
import path from 'node:path';
// SQLite and HTTP/SSE boundaries; worker execution is held at the process port.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { workflowBoard, until } from '../../fixtures/workflow-board.js';
import { workflowHttp } from '../../fixtures/workflow-http.js';
import { validateWebBoardSnapshot } from '../../../src/interfaces/web/transport.js';
import { manualTimers } from '../presentation/web-host.integration.fixture.js';
import { configureMissionWriteAuthorization } from '../../../src/application/ports/mission-write-authorization.js';
import { missionId } from '../../../src/domain/mission.js';
import { agentFamily } from '../../../src/domain/agents.js';

function admitBurst(slugs: readonly string[], post: (_slug: string, _requestKey: string) => Promise<Response>): Promise<string[]> {
  return Promise.all(slugs.map(async (slug, index) => {
    const response = await post(slug, `delivery-${index}`);
    assert.equal(response.status, 202, response.status === 202 ? '' : `${slug}: ${await response.text()}`);
    const { value }: { value: { operationId: string } } = await response.json();
    return value.operationId;
  }));
}

function isolateProcessTable(t: TestContext, root: string): void {
  // These admission cases hold their workers at the process port.
  const bin = path.join(root, '.fixture-bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'ps'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath ?? ''}`;
  t.after(() => {
    if (previousPath === undefined) { delete process.env.PATH; }
    else { process.env.PATH = previousPath; }
  });
}

test('ten admissions commit active, one lane event and preparing before held work; retries join and competitors conflict (TASK-2750)', { timeout: 10_000 }, async t => {
  const timers = manualTimers();
  let admitting = false;
  const fixture = await workflowBoard(10, {
    inProcess: true, worktrees: false, subscription: timers.options,
    async beforeProjection() {
      if (admitting && !await fixture.allWorkersHeld) {
        throw new Error('Fixture closed before all admitted workers were held');
      }
    },
  });
  t.after(() => fixture.close());
  isolateProcessTable(t, fixture.root);
  const activity = new SqliteExecutionActivityStore(fixture.database, resolveCanonicalRepositoryId(fixture.root));
  const host = await fixture.start();
  await timers.tick();
  await until(() => timers.scheduled, 'initial projection completion');
  const http = await workflowHttp(host);
  // Replay the initial projection if it completed before this client connected (PX-0058.04).
  const events = await fetch(`${host.origin}/api/events`, { headers: { 'last-event-id': '0' } });
  const reader = events.body!.getReader(); t.after(() => reader.cancel().catch(() => {}));
  // Consume the initial projection frame before admission so a later change satisfies the wait.
  assert.match(new TextDecoder().decode((await reader.read()).value), /invalidate/);
  // Read the real projection once the admission burst is held at the worker port.
  admitting = true;
  const ids = await admitBurst(fixture.slugs, http.post);
  admitting = false;
  for (const [index, slug] of fixture.slugs.entries()) {
    assert.ok(fixture.entered(slug), `${slug} entered held preparation before the response`);
    const loaded = await fixture.store.load(slug as never);
    assert.equal(loaded.kind === 'found' && loaded.mission.status, 'active');
    const lane = await fixture.database.query('SELECT * FROM board_lane_events WHERE mission_id = ?', [slug]);
    assert.equal(lane.length, 1);
    const operation = await fixture.service.operation(ids[index]);
    assert.equal(operation?.phase, 'executing', 'the claimed command owns execution while preparation is held');
    assert.match((await activity.loadMissionCurrentWork(missionId(slug)))[0]?.frames.at(-1)?.event.summary ?? '', /preparing/, 'preparation is activity, not another execution phase');
  }
  // Advance detection once after every worker reached its held preparation state.
  await timers.tick();
  await until(() => timers.scheduled, 'completed held-state refresh');
  const frame = await reader.read(); assert.match(new TextDecoder().decode(frame.value), /invalidate/);
  const snapshot = await http.snapshot(); assert.equal(validateWebBoardSnapshot(snapshot).ok, true);
  for (const slug of fixture.slugs) {
    const card = snapshot.stages.flatMap((stage: { cards: Array<{ id: string; status: string; activity: { work: { summary: string } } }> }) => stage.cards).find((card: { id: string }) => card.id === slug);
    assert.equal(card.status, 'active'); assert.match(card.activity.work.summary, /preparing/);
  }
  const duplicate = await http.post(fixture.slugs[0], 'delivery-0'); assert.equal(duplicate.status, 202);
  assert.equal((await duplicate.json()).value.operationId, ids[0]);
  assert.equal((await http.post(fixture.slugs[0], 'competing-tab')).status, 409);
  // A fresh browser/host sees the same committed owners before any gate release.
  const reloaded = await workflowHttp(await fixture.start());
  const reload = await reloaded.snapshot();
  const cards = reload.stages.flatMap((stage: { cards: Array<{ id: string; status: string; activity: { work: { summary: string } } }> }) => stage.cards);
  assert.deepEqual(cards.map((card: { id: string }) => card.id).sort(), [...fixture.slugs].sort());
  for (const card of cards) { assert.equal(card.status, 'active'); assert.match(card.activity.work.summary, /preparing/); }
  for (const slug of fixture.slugs) { fixture.release(slug); }
  for (const id of ids) { await until(async () => (await fixture.service.operation(id))?.phase === 'completed', 'completion after barrier release'); }
});

test('a refused admission surfaces while another response waits for workers (px-0082.03)', { timeout: 10_000 }, async t => {
  const timers = manualTimers();
  const projectionWaiting = Promise.withResolvers<void>();
  let admitting = false;
  const fixture = await workflowBoard(2, {
    inProcess: true, worktrees: false, subscription: timers.options,
    async beforeProjection() {
      if (admitting) {
        projectionWaiting.resolve();
        if (!await fixture.allWorkersHeld) { throw new Error('Fixture closed before all admitted workers were held'); }
      }
    },
  });
  t.after(() => fixture.close());
  isolateProcessTable(t, fixture.root);
  const http = await workflowHttp(await fixture.start());
  await http.snapshot();

  admitting = true;
  const missing = 'task-missing-worker';
  await assert.rejects(admitBurst([fixture.slugs[0], missing], async (slug, key) => {
    if (slug === missing) { await projectionWaiting.promise; }
    return http.post(slug, key);
  }), {
    actual: 503,
    expected: 202,
    message: /task-missing-worker: .*Mission authority could not find this mission/,
  });
  assert.equal(await fixture.service.current(missing), null, 'the refused request never acquired an operation');
  await fixture.close();
  assert.equal(fs.existsSync(fixture.root), false);
});

test('review from an agent with no operation is refused before admission (wr-agent-nested-review-no-fence)', { timeout: 10_000 }, async t => {
  const fixture = await workflowBoard(1, { inProcess: true });
  t.after(async () => {
    configureMissionWriteAuthorization(null);
    await fixture.close();
  });
  const [slug] = fixture.slugs;
  const id = missionId(slug);
  const seeded = await fixture.store.load(id);
  if (seeded.kind !== 'found') { assert.fail(`Expected fixture Mission ${slug}, got ${seeded.kind}`); }
  assert.equal(seeded.mission.status, 'refined');
  await fixture.store.save({ ...seeded.mission, status: 'active', rawStatus: 'active', assignee: agentFamily('codex') }, seeded.version);
  const before = await fixture.store.load(id);
  const errors: string[] = [];

  const { run } = await import('../../../src/composition/create-cli.js');
  const exit = await run(['review', slug], {
    baseCwd: path.join(fixture.root, 'worktrees', slug),
    environment: {
      ...fixture.configuration.forwardedEnvironment,
      PARALLIX_AGENT_LAUNCH: '1',
      PARALLIX_WORKFLOW_OPERATION: undefined,
      PARALLIX_WORKFLOW_GENERATION: undefined,
    },
    error: line => { errors.push(line); return line; },
  });

  assert.equal(exit, 1, errors.join('\n'));
  assert.match(errors.join('\n'), /parent workflow owns/);
  assert.deepEqual(await fixture.store.load(id), before, 'the active Mission, version and absence of a Review are retained');
  assert.deepEqual(await fixture.database.query('SELECT id FROM workflow_operations'), [], 'review never acquired an operation');
  assert.deepEqual(await fixture.database.query('SELECT id FROM board_lane_events'), [], 'review never recorded a lane transition');
});
