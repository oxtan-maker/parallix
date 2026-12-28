import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import type { Scenario } from '../../fixtures/workflow-scenario.js';
import { checkWorkflowDatabasePath } from '../../fixtures/workflow-database.js';
import { activeOperation } from '../../fixtures/active-scenario.js';
import { REVIEW_ACTION_STARTED_EVENT, type ReviewActionStarted } from '../../../src/application/ports/review-action-history.js';
import { REVIEW_START_DECISION_EVENT } from '../../../src/application/verification-policy/review-start-decision.js';
import { verificationObservationContext } from '../../../src/adapters/verification/verification-proof-inputs.js';
import { active, approved, handoffWorkflow, head, status, storedHandoff } from '../../fixtures/handoffs.js';
import { corrected, finding, finishRepair, greeting, requestChange, task } from '../../fixtures/handoffs-goldens.js';
import { asReviewer, exhaustReviewActions, prepareRound, reviewWorkflow } from '../../fixtures/review-scenario.js';
import { withBoard } from '../../fixtures/workflow-browser.js';
import { runGit } from '../../fixtures/e2e-lifecycle-fixture.js';
import { seedRefinedMission } from '../../fixtures/active-refined.js';
import { author } from '../../fixtures/workflow-goldens.js';
import { SqliteDatabaseAdapter } from '../../../src/adapters/sqlite/database-adapter.js';
import { SqliteOperationalHistoryRepository } from '../../../src/adapters/sqlite/operational-history-repository.js';
import type { ReviewRoundSummary } from '../../../src/application/projections/review-history.js';

async function reviewActions(s: Scenario): Promise<ReviewActionStarted[]> {
  const file = path.join(s.stateHome, 'parallix.db');
  checkWorkflowDatabasePath(s.stateHome, file);
  const db = new SqliteDatabaseAdapter();
  try {
    await db.open({ path: file, readOnly: true });
    const rows = await new SqliteOperationalHistoryRepository(db).findByTypeForMission(REVIEW_ACTION_STARTED_EVENT, task);
    return rows.map(row => JSON.parse(row.eventData) as ReviewActionStarted)
      .sort((a, b) => a.actionSequence - b.actionSequence);
  } finally { await db.close(); }
}

type Entry = 'CLI' | 'Board';

function observedCalls(s: Scenario) {
  return fs.readFileSync(path.join(s.stateHome, 'observed.jsonl'), 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
}

function recoveryHistory(s: Scenario) {
  const file = path.join(s.stateHome, 'parallix.db');
  checkWorkflowDatabasePath(s.stateHome, file);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const history = db.prepare(`SELECT event_type, event_data FROM operational_history
      WHERE event_type LIKE 'review.%' OR event_type LIKE 'verification.%' OR event_type LIKE 'rebound.%'
      ORDER BY id`).all().map(row => ({ type: row.event_type, data: JSON.parse(String(row.event_data)) }));
    const events = db.prepare('SELECT * FROM mission_review_events WHERE mission_id = ? ORDER BY position').all(task);
    const subjects = db.prepare(`SELECT change_kind, provider, provider_change_id, provider_url, source_branch, target_branch, revision
      FROM mission_review_rounds WHERE mission_id = ? ORDER BY position`).all(task);
    const actions = history.filter(event => event.type === REVIEW_ACTION_STARTED_EVENT).map(event => event.data);
    const used = actions.at(-1)?.actionSequence ?? 0;
    const limit = actions.at(-1)?.configuredLimit ?? 40;
    const decisions = history.filter(event => event.type === REVIEW_START_DECISION_EVENT).map(event => event.data);
    return { events, subjects, history, decisions, budget: { used, limit, remaining: limit - used } };
  } finally { db.close(); }
}

function comparable(s: Scenario, value: unknown) {
  // Seed the commit labels by ancestry. Reusing an old revision and binding to
  // a new one must compare differently, even when both SHAs vary by fixture.
  const revisions = runGit(s.worktreePath(task), ['rev-list', '--reverse', 'HEAD']).split('\n');
  const config = verificationObservationContext(s.worktreePath(task)).configuration;
  const ids = new Map<string, number>();
  const generated = (key: string) => {
    if (!ids.has(key)) { ids.set(key, ids.size); }
    return '<id:' + ids.get(key) + '>';
  };
  const root = path.dirname(s.repoRoot);
  return JSON.parse(JSON.stringify(value, (key, entry: unknown) => {
    // These are elapsed times computed from the independently generated run
    // timestamps. Retain the distinction between observed and unavailable.
    if (['runDurationMs', 'reviewMs', 'humanWaitMs', 'wallMs', 'userUs', 'systemUs'].includes(key)
      && typeof entry === 'number') { return '<elapsed>'; }
    if (typeof entry !== 'string') { return entry; }
    if (key === 'configuration' && entry === config) { return '<fixture-config>'; }
    return entry.replaceAll(root, '<fixture>')
      .replace(/\b[0-9a-f]{40}\b/g, match => revisions.includes(match) ? '<commit:' + revisions.indexOf(match) + '>' : match)
      .replace(/\b\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z?\b/g, '<time>')
      .replace(/\b(review-[a-z]+-a\d+)-([0-9a-z]+)\b/g, (match, role) => role + '-' + generated(match))
      .replace(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/g, generated);
  }));
}

async function resumeInBoard(s: Scenario) {
  await withBoard(s, async page => {
    const resume = page.locator('[data-action-kind="review:submit"][aria-disabled="false"]').filter({ hasText: 'Resume review' }).last();
    const receipt = page.waitForResponse(response => new URL(response.url()).pathname === '/api/commands', { timeout: 10000 });
    await resume.click();
    const response = await receipt;
    const admitted = await response.json();
    assert.equal(response.status(), 202, JSON.stringify(admitted));
    const operationUrl = new URL(admitted.value.statusUrl, page.url()).href;
    const original = response.request();
    const headers = await original.allHeaders();
    const client = page.context().request;
    // The operator can leave the Board after admission. The dispatcher owns
    // settlement, and the authenticated HTTP client can still replay the request.
    await page.goto('about:blank');
    const deadline = Date.now() + 15000;
    for (;;) {
      const result = await client.get(operationUrl);
      assert.equal(result.status(), 200);
      const { operation } = await result.json();
      if (operation.phase === 'completed') { break; }
      assert.ok(['accepted', 'executing'].includes(operation.phase) && Date.now() < deadline, JSON.stringify(operation));
      await delay(250);
    }
    const snapshot = recoveryHistory(s);
    const replay = await client.post(original.url(), {
      headers: { 'content-type': headers['content-type'], origin: headers.origin, 'x-px-csrf': headers['x-px-csrf'] },
      data: original.postData()!,
    });
    assert.equal(replay.status(), 200);
    const result = await replay.json();
    assert.equal(result.value.operationId, admitted.value.operationId);
    assert.equal(result.value.phase, 'completed');
    assert.deepEqual(recoveryHistory(s), snapshot);
  });
}

async function withoutProcessTable(s: Scenario, exercise: () => void | Promise<void>) {
  const probe = path.join(s.stateHome, 'workflow-pids.unavailable');
  fs.writeFileSync(probe, '');
  try { await exercise(); } finally { fs.unlinkSync(probe); }
}

async function resumeScenario(t: TestContext, entry: Entry, moved: boolean) {
  let evidence: unknown;
  await reviewWorkflow('manual', async s => {
    const lane = moved ? 'active' : 'review';
    let start: { tree: string; revision: string; candidate: string; before: ReturnType<typeof storedHandoff>;
      initial: ReturnType<typeof recoveryHistory> } | undefined;
    await t.test('retain the committed candidate, open round and exhausted budget', async () => {
      const { tree, revision } = prepareRound(s);
      if (moved) {
        asReviewer(s, requestChange);
        fs.writeFileSync(path.join(tree, 'hello.sh'), corrected);
        runGit(tree, ['commit', '-am', 'Manual punctuation repair']);
      }
      const candidate = head(tree);
      assert.equal(runGit(tree, ['show', candidate + ':hello.sh']), (moved ? corrected : greeting).trim());
      await exhaustReviewActions(s, revision);
      const before = storedHandoff(s);
      assert.equal(before.missionStatus, lane);
      assert.equal(before.history.at(-1).phase, moved ? 'fixing' : 'reviewing');
      const initial = recoveryHistory(s);
      assert.equal(initial.budget.used, 46);
      assert.equal(initial.budget.limit, 40);
      start = { tree, revision, candidate, before, initial };
    });
    assert.ok(start);
    const { tree, revision, candidate, before, initial } = start;
    s.worker.env.PARALLIX_TEST_OBSERVE_REVIEW_POLICY = '1';
    const [repair, verify] = finishRepair;
    s.expectCalls(moved ? [{ ...repair, expectFiles: { 'hello.sh': corrected }, files: undefined, commit: undefined }, verify]
      : [{ ...verify, expectFiles: { 'hello.sh': greeting } }]);

    if (entry === 'CLI') {
      const { recovery } = status(s).review;
      assert.equal(recovery.humanStop, null);
      assert.match(recovery.guidance, /46 used, configured limit 40.*px review task-42.*Board's Resume review.*bounded headroom/);
      if (!moved) {
        await withoutProcessTable(s, () => {
          assert.match(s.px(['review', task], 'fail'), /Absence of owned work is unconfirmed/);
        });
        assert.deepEqual(recoveryHistory(s), initial);
      }
      assert.match(s.px(['review', task]), /Round 1 · review action limit 52/);
    } else {
      await resumeInBoard(s);
    }
    const operation = await activeOperation(s);
    assert.equal(operation?.phase, 'completed');
    assert.equal(operation.actor, 'operator');
    const after = moved ? approved(s, 2, corrected) : approved(s, 1, greeting);
    assert.equal(after.review.history[0].decidedRevision, moved ? revision : candidate);
    assert.equal(after.review.recovery, null);
    const settled = recoveryHistory(s);
    const calls = observedCalls(s);
    assert.deepEqual(calls, moved ? [0, 1, 2] : [0, 1], 'each scripted launch must occur once in order');
    assert.ok(settled.decisions.some(decision => decision.actualAction === 'agent'), JSON.stringify(settled.decisions));
    const policy = fs.readFileSync(path.join(s.stateHome, 'review-policy.jsonl'), 'utf8').trimEnd().split('\n')
      .map(line => JSON.parse(line));
    assert.ok(policy.some(selection => selection.inputs.some((input: { ok: boolean }) => input.ok)));
    assert.equal(settled.budget.used > initial.budget.used, true);
    assert.ok(settled.budget.remaining > 0);
    if (entry === 'CLI') {
      assert.match(s.px(['review', task]), /POMDP selected human for task-42/);
      assert.equal((await activeOperation(s))?.providerStarted, false);
      const repeated = recoveryHistory(s);
      assert.deepEqual(repeated.events, settled.events);
      assert.deepEqual(repeated.decisions, settled.decisions);
      assert.deepEqual(repeated.history.slice(0, settled.history.length), settled.history);
      assert.ok(repeated.history.slice(settled.history.length).every(event =>
        event.type === REVIEW_ACTION_STARTED_EVENT && event.data.action === 'human'));
      assert.deepEqual(observedCalls(s), calls);
      assert.deepEqual(status(s).review.history, after.review.history);
    }

    evidence = comparable(s, {
      before: { missionStatus: before.missionStatus, history: before.history, initial, candidate, revision,
        configuration: fs.readFileSync(path.join(tree, 'workflow.config.json'), 'utf8') },
      after: { missionStatus: after.missionStatus, review: after.review, settled, calls, policy,
        stop: { phase: operation?.phase, reason: operation?.reason, providerStarted: operation?.providerStarted },
        permit: operation?.reviewOperatorResume },
    });
  });
  assert.ok(evidence);
  return evidence;
}

for (const moved of [false, true]) {
  const state = moved ? 'changed' : 'unchanged';
  test(`UC-8.3 CLI and Board Resume agree on a stalled round with ${state} HEAD (PX-0123.03)`, async t => {
    let cli: unknown;
    await t.test('resume through px review', async entry => {
      cli = await resumeScenario(entry, 'CLI', moved);
    });
    await t.test('resume through the authenticated Board and compare with CLI', async entry => {
      const board = await resumeScenario(entry, 'Board', moved);
      assert.deepEqual(board, cli);
    });
  });
}

test('UC-8.3 the automatic entry one below its lifetime ceiling records action 40 without launching (PX-0077)', () =>
  reviewWorkflow('manual', async s => {
    const { tree, revision } = prepareRound(s);
    await exhaustReviewActions(s, revision, 39);
    const candidate = head(tree);
    assert.match(s.px(['--fixture-automatic', 'review', task], 'fail'), /action limit 40 reached at action 40/);
    const boundary = (await reviewActions(s)).at(-1);
    assert.deepEqual(boundary?.failureReason?.context, { count: 40, limit: 40 });
    assert.equal(boundary?.action, 'human');
    assert.equal(head(tree), candidate);
    const stopped = status(s).review;
    assert.equal(stopped.recovery.humanStop, 'action limit 40 reached');
    assert.equal(stopped.history[0].decidedRevision, null);
    assert.match(s.px(['--fixture-automatic', 'review', task], 'fail'), /Review stopped for the operator/);
    assert.equal((await reviewActions(s)).at(-1)?.actionSequence, 40);
  }));

test('UC-8.3 one fresh-round reserve pays only the stopped-round cost (PX-0077)', () =>
  handoffWorkflow('stoppedLimit', async s => {
    await seedRefinedMission(s, task, author);
    assert.match(s.px(active(), 'fail'), /Workflow owner exited/);
    const before = status(s).review;
    assert.equal(before.phase, 'fixing');
    await exhaustReviewActions(s, before.history[0].decidedRevision, 40);
    const output = s.px(['review', task], 'fail');
    assert.match(output, /Round 1 · review action limit 46/);
    assert.match(output, /Round 2 · review action limit 47/);
    assert.match(output, /Round 3 · review action limit 47/);
    assert.match(output, /action limit 47 reached at action 47/);
    const starts = (await reviewActions(s)).slice(40);
    assert.deepEqual(starts.map(start => [start.actionSequence, start.action, start.configuredLimit]), [
      [41, 'repair', 46], [42, 'human', 47], [43, 'tests', 47], [44, 'agent', 47],
      [45, 'repair', 47], [46, 'human', 47], [47, 'tests', 47],
    ]);
    const after = status(s).review;
    assert.equal(after.round, 3);
    const history: readonly ReviewRoundSummary[] = after.history;
    assert.deepEqual(history.slice(0, 2).map(round => round.fixes.length), [1, 1]);
    assert.equal(history[2].decidedRevision, null);
    assert.match(after.recovery.guidance, /action limit 47 reached/);
  }));

test('UC-8.3 stopped-round and fresh-round work preserve a larger configured limit (PX-0077)', () =>
  handoffWorkflow('largerLimit', async s => {
    const file = path.join(s.repoRoot, 'workflow.config.json');
    const config = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...config, reviewActionLimit: 50 }));
    runGit(s.repoRoot, ['commit', '-am', 'Configure larger allowance']);
    await seedRefinedMission(s, task, author);
    assert.match(s.px(active(), 'fail'), /Workflow owner exited/);
    const before = status(s).review;
    assert.equal(before.phase, 'fixing');
    assert.deepEqual(before.history[0].fixes, []);
    await exhaustReviewActions(s, before.history[0].decidedRevision, 40);

    const output = s.px(['review', task]);
    for (const round of [1, 2, 3]) {
      assert.ok(output.includes(`Round ${round} · review action limit 50`), output);
    }
    const starts = (await reviewActions(s)).slice(40);
    assert.equal(starts[0].action, 'repair');
    assert.deepEqual(new Set(starts.map(start => start.configuredLimit)), new Set([50]));
    const after = status(s).review;
    assert.equal(after.round, 3);
    assert.equal(after.phase, 'approved');
    assert.equal(after.recovery, null);
  }));

for (const [name, limit, phase] of [['initialLimit', 1, 'reviewing'], ['repairLimit', 4, 'fixing']] as const) {
  test('UC-8.3 only the operator can resume at the ' + phase + ' ceiling (wr-action-ceiling-no-operator-headroom)', () =>
    handoffWorkflow(name, async s => {
      const file = path.join(s.repoRoot, 'workflow.config.json');
      const config = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.writeFileSync(file, JSON.stringify({ ...config, reviewActionLimit: limit }));
      runGit(s.repoRoot, ['commit', '-am', 'Configure the review action limit']);
      await seedRefinedMission(s, task, author);

      const stop = 'action limit ' + limit + ' reached';
      const output = s.px(active(), 'fail');
      assert.ok(output.includes(stop + ' at action ' + limit));
      const pending = status(s).review;
      assert.equal(pending.phase, phase);
      assert.equal(pending.recovery.humanStop, stop);
      assert.match(pending.recovery.guidance, /operator can resume with px review task-42/);
      assert.equal(pending.approvalCoverage, null);
      const [first] = pending.history;
      assert.deepEqual(first.fixes, []);
      assert.deepEqual(first.findingSummaries, phase === 'fixing' ? [finding] : []);
      assert.equal(first.disposition, phase === 'fixing' ? 'REQUEST_CHANGES' : null);

      const work = head(s.worktreePath(task));
      const automatic = s.px(['--fixture-automatic', 'review', task], 'fail');
      assert.ok(automatic.includes('Review stopped for the operator (' + stop + ')'));
      assert.match(s.px(['review', task, '--submit'], 'fail'), /stopped.*Run px review task-42 to resume verification/);
      assert.match(s.px(active(), 'fail'), /Review stopped for the operator.*Run px review task-42/);
      const lead = s.px(['lead', '--dry-run']);
      assert.match(lead, /board offers px review task-42 \(operator action\)/);
      assert.match(s.px(['lead', task, '--once']), /waiting for the operator to run px review task-42/);
      assert.deepEqual(storedHandoff(s).history, pending.history);
      assert.equal(head(s.worktreePath(task)), work);

      const resume = s.px(['review', task]);
      // Five runnable actions plus the stop record, on top of the lifetime count.
      assert.ok(resume.includes('Round 1 · review action limit ' + (limit + 6)));
      const current = phase === 'fixing' ? approved(s, 2, corrected) : approved(s, 1, greeting);
      assert.equal(current.review.recovery, null);
      const [resumed, next] = current.review.history;
      assert.equal(resumed.startRevision, first.startRevision);
      if (phase === 'fixing') {
        assert.equal(resumed.decidedRevision, first.decidedRevision);
        assert.equal(resumed.fixes.length, 1);
        assert.match(resumed.fixes[0], /^F1: CHANGES_MADE/);
        assert.notEqual(next.decidedRevision, resumed.decidedRevision);
      }
    }));
}
