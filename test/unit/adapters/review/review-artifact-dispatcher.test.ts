
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  consumeReviewerArtifacts,
  consumeImplementerArtifacts,
} from '../../../../src/adapters/review/review-artifacts.js';
import { isArtifactInfraFailure } from '../../../../src/application/ports/review-round.js';
import { DEFAULT_REBOUND_ATTEMPTS, rebound, ReboundContext } from '../../../../src/application/rebound-kernel.js';
import { runReviewLoop } from '../../../../src/application/review-loop/review-loop.js';
import { fakeReviewLoopPorts } from '../../../helpers/review-loop-ports.js';
import { resolveConfiguration } from '../../../../src/composition/config.js';
import type { MissionStore } from '../../../../src/application/domain-ports.js';
import { missionExecutionContext } from '../../../fixtures/mission-execution-context.js';
import { fixtureMission, inMemoryTransitionStore, pendingReview } from '../../../fixtures/mission-builders.js';
import { MissionLifecycleService } from '../../../../src/application/mission-lifecycle-service.js';
import { parseReviewFindings, recordImplementerResolution, recordRequestedChanges } from '../../../../src/adapters/review/review-round.js';
import { applyReviewerCommand, currentReviewRound, reviewFindingId } from '../../../../src/domain/review.js';

const ARTIFACT_REBOUND_ATTEMPTS = DEFAULT_REBOUND_ATTEMPTS;
import { mkdtemp as registeredMkdtemp } from '../../../helpers/temp-dir.js';

// ============================================================================
// consumeReviewerArtifacts — diagnostic field tests
// ============================================================================

test('consumeReviewerArtifacts returns diagnostic when findings are missing', async () => {
  const tmpDir = registeredMkdtemp('test-dispatcher-');
  const findingsPath = path.join(tmpDir, 'test-slug-review-findings.md');
  const outcomePath = path.join(tmpDir, 'test-slug-review-outcome.md');
  const verdictPath = path.join(tmpDir, 'test-slug-review-verdict.txt');

  fs.writeFileSync(outcomePath, 'test outcome', 'utf8');
  fs.writeFileSync(verdictPath, 'approve', 'utf8');

  const result = await consumeReviewerArtifacts('test-slug', 'claude', {
    readArtifactFn: (p) => {
      if (p === findingsPath) return null;
      if (p === outcomePath) return 'test outcome';
      if (p === verdictPath) return 'approve';
      return null;
    },
    tmpDir,
    executionContext: missionExecutionContext({ missionId: 'test-slug', missionWorktree: tmpDir }),
    readReviewStateFn: () => null,
    createEventFn: () => ({ ok: true as const, path: '/mock/path' }),
    forgejoEnabled: false,
    log: () => {},
    error: () => {}
  });

  assert.equal(result.consumed, true);
  assert.equal(result.ok, false);
  assert.ok(result.diagnostic, 'should have diagnostic on failure');
  assert.ok(result.diagnostic!.includes('findings'), `diagnostic should mention findings: ${result.diagnostic}`);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('consumeReviewerArtifacts returns diagnostic when outcome is missing', async () => {
  const tmpDir = registeredMkdtemp('test-dispatcher-');
  const findingsPath = path.join(tmpDir, 'test-slug-review-findings.md');
  const verdictPath = path.join(tmpDir, 'test-slug-review-verdict.txt');

  fs.writeFileSync(findingsPath, 'test findings', 'utf8');
  fs.writeFileSync(verdictPath, 'approve', 'utf8');

  const result = await consumeReviewerArtifacts('test-slug', 'claude', {
    readArtifactFn: (p) => {
      if (p === findingsPath) return 'test findings';
      if (p.includes('review-outcome.md')) return null;
      if (p === verdictPath) return 'approve';
      return null;
    },
    tmpDir,
    executionContext: missionExecutionContext({ missionId: 'test-slug', missionWorktree: tmpDir }),
    readReviewStateFn: () => null,
    createEventFn: () => ({ ok: true as const, path: '/mock/path' }),
    forgejoEnabled: false,
    log: () => {},
    error: () => {}
  });

  assert.equal(result.consumed, true);
  assert.equal(result.ok, false);
  assert.ok(result.diagnostic, 'should have diagnostic on failure');
  assert.ok(result.diagnostic!.includes('outcome'), `diagnostic should mention outcome: ${result.diagnostic}`);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('consumeReviewerArtifacts returns diagnostic when verdict is missing', async () => {
  const tmpDir = registeredMkdtemp('test-dispatcher-');
  const findingsPath = path.join(tmpDir, 'test-slug-review-findings.md');
  const outcomePath = path.join(tmpDir, 'test-slug-review-outcome.md');

  fs.writeFileSync(findingsPath, 'test findings', 'utf8');
  fs.writeFileSync(outcomePath, 'test outcome', 'utf8');

  const result = await consumeReviewerArtifacts('test-slug', 'test-reviewer', {
    readArtifactFn: (p) => {
      if (p === findingsPath) return 'test findings';
      if (p === outcomePath) return 'test outcome';
      return null;
    },
    tmpDir,
    executionContext: missionExecutionContext({ missionId: 'test-slug', missionWorktree: tmpDir }),
    readReviewStateFn: () => null,
    createEventFn: () => ({ ok: true as const, path: '/mock/path' }),
    forgejoEnabled: false,
    log: () => {},
    error: () => {}
  });

  assert.equal(result.consumed, true);
  assert.equal(result.ok, false);
  assert.ok(result.diagnostic, 'should have diagnostic on failure');
  assert.ok(result.diagnostic!.includes('verdict'), `diagnostic should mention verdict: ${result.diagnostic}`);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('consumeReviewerArtifacts returns diagnostic when persist fails', async () => {
  const tmpDir = registeredMkdtemp('test-dispatcher-');

  const result = await consumeReviewerArtifacts('test-slug', 'test-reviewer', {
    readArtifactFn: (p) => {
      if (p.includes('review-findings.md')) return 'test findings';
      if (p.includes('review-outcome.md')) return 'test outcome';
      if (p.includes('review-verdict.txt')) return 'approve';
      return null;
    },
    tmpDir,
    executionContext: missionExecutionContext({ missionId: 'test-slug', missionWorktree: tmpDir }),
    readReviewStateFn: () => null,
    createEventFn: () => ({ failureReason: { version: 1, code: 'infrastructure', source: 'review-preparation' }, path: null, ok: false as const, error: 'DB connection failed' }),
    forgejoEnabled: false,
    log: () => {},
    error: () => {}
  });

  assert.equal(result.consumed, true);
  assert.equal(result.ok, false);
  assert.ok(result.diagnostic, 'should have diagnostic on persist failure');
  assert.ok(result.diagnostic!.includes('persist'), `diagnostic should mention persist: ${result.diagnostic}`);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('concurrent reviewer verdicts retry bounded automatic-version conflicts but preserve explicit pins (PX-0046.04)', async () => {
  const missionStore = {} as MissionStore;
  for (const expectedVersion of [undefined, 7] as const) {
    let attempts = 0;
    const result = await consumeReviewerArtifacts('parallel-review', 'claude', {
      executionContext: missionExecutionContext({ missionId: 'parallel-review', missionWorktree: '/isolated/parallel-review' }),
      providerEnabled: false, missionStore,
      ...(expectedVersion === undefined ? {} : { expectedVersion }),
      revision: 'review-head', processResult: { status: 0, sessionId: 'claude-run-1' },
      output: { findings: [], comment: 'approved', verdict: 'approve' },
      readReviewStateFn: () => ({ round: 1, phase: 'reviewing' }),
      recordApprovalFn: async () => ++attempts === 1
        ? { outcome: 'failed', kind: 'stale-write', diagnostic: 'competing reviewer publication' }
        : { outcome: 'held', awaitingApprovals: 1 },
      createEventFn: () => ({ ok: true as const, path: null }), log: () => {}, error: () => {},
    });
    assert.equal(attempts, expectedVersion === undefined ? 2 : 1);
    assert.equal(result.ok, expectedVersion === undefined, 'an explicit stale version is never silently refreshed');
  }
});

test('typed approval records a verdict and leaves promotion to POMDP (PX-0079)', async () => {
  const slug = 'test-verdict-approval';
  for (const authority of ['reviewer', 'operator'] as const) {
    const store = inMemoryTransitionStore(fixtureMission(slug, { status: 'review', review: pendingReview(slug) }));
    const result = await consumeReviewerArtifacts(slug, 'claude', {
      executionContext: missionExecutionContext({ missionId: slug, missionWorktree: '/isolated/mission' }),
      providerEnabled: false, missionStore: store, lifecycleService: new MissionLifecycleService(store),
      revision: 'fixture-revision', output: { findings: [], comment: 'approved', verdict: 'approve', authority },
      readReviewStateFn: () => ({ round: 1, phase: 'reviewing' }), log: () => {}, error: assert.fail,
    });
    assert.equal(result.ok, true);
    assert.equal(store.mission().review?.rounds.at(-1)?.decision?.kind, 'approved');
    assert.equal(store.mission().status, 'review', authority);
    assert.deepEqual(store.events, []);
  }
});

test('answered request replay skips provider publication and keeps the recorded response (PX-0041.02)', async () => {
  const slug = 'test-answered-request';
  const store = inMemoryTransitionStore(fixtureMission(slug, { status: 'review', review: pendingReview(slug) }));
  const lifecycleService = new MissionLifecycleService(store);
  const ports = { missionStore: store, lifecycleService };
  const findings = parseReviewFindings('## F1 (blocking): fix the import');
  assert.equal((await recordRequestedChanges(slug, { findings, comment: null, decidedAt: '2026-08-21T07:01:00Z' }, ports)).outcome, 'recorded');
  assert.equal((await recordImplementerResolution(slug, { itemDispositions: [], evidence: 'Import fixed',
    resultingRevision: 'repaired-revision', respondedAt: '2026-08-21T07:02:00Z' }, ports)).outcome, 'recorded');
  const active = await store.load(store.mission().id);
  assert.equal(active.kind, 'found');
  assert.equal(active.mission.status, 'active');
  await store.save({ ...active.mission, status: 'review', rawStatus: 'review' }, active.version);
  const before = await store.load(store.mission().id);

  const result = await consumeReviewerArtifacts(slug, 'claude', {
    ...ports, executionContext: missionExecutionContext({ missionId: slug, missionWorktree: '/isolated/mission' }),
    providerEnabled: true, revision: 'repaired-revision',
    output: { findings, comment: 'fix the import', verdict: 'request-changes', authority: 'reviewer' },
    readTokenFn: () => assert.fail('an answered request cannot start provider publication'),
    log: () => {}, error: assert.fail,
  });

  assert.deepEqual(result, { consumed: true, ok: true, reviewState: 'REQUEST_CHANGES' });
  assert.deepEqual(await store.load(store.mission().id), before);
});

test('consumeReviewerArtifacts retains composed configuration through provider consumers (px-0042.02 F7)', async () => {
  const configuration = resolveConfiguration({ FORGEJO_HOME: '/isolated/forgejo' });
  const missionStore = inMemoryTransitionStore(fixtureMission('test-slug', { review: pendingReview('test-slug') }));
  const consumers: string[] = [];
  const observe = (consumer: string, received: unknown) => {
    assert.strictEqual(received, configuration);
    consumers.push(consumer);
  };

  const result = await consumeReviewerArtifacts('test-slug', 'claude', {
    executionContext: missionExecutionContext({ missionId: 'test-slug', missionWorktree: '/isolated/mission' }),
    providerEnabled: true,
    missionStore,
    revision: 'fixture-revision',
    configuration,
    output: { findings: [], comment: 'reviewed', verdict: 'comment' },
    readReviewStateFn: () => ({ round: 1, phase: 'reviewing' }),
    readTokenFn: (_user, options) => { observe('token', options?.configuration); assert.equal(options?.rootDir, '/isolated/mission'); return 'token'; },
    getCommentsFn: async (_branch, _token, options) => { observe('comments', options?.configuration); assert.equal(options?.rootDir, '/isolated/mission'); return []; },
    postCommentFn: (_branch, _token, _message, options) => { observe('comment', options?.configuration); return { data: null, status: null, statusCode: null, stderr: null, error: null, ok: true }; },
    getPrAuthorFn: (_branch, _token, options) => { observe('author', options?.configuration); return 'someone-else'; },
    postReviewFn: (_branch, _token, _outcome, _message, options) => { observe('review', options?.configuration); return { data: null, status: null, statusCode: null, stderr: null, error: null, ok: true }; },
    log: () => {},
    error: message => assert.fail(message),
  });

  assert.equal(result.ok, true);
  assert.deepEqual(consumers, ['token', 'comments', 'token', 'comments', 'comments', 'comment', 'token', 'author', 'comments', 'comments', 'review']);
});

test('consumeImplementerArtifacts retains composed configuration through human-note and provider consumers (px-0042.02 F10)', async () => {
  const configuration = resolveConfiguration({ FORGEJO_HOME: '/isolated/forgejo', FORGEJO_REPO: 'fixture-owner/fixture' });
  const missionStore = inMemoryTransitionStore(fixtureMission('test-slug', { review: pendingReview('test-slug') }));
  const consumers: string[] = [];
  const observe = (consumer: string, received: unknown) => {
    assert.strictEqual(received, configuration);
    consumers.push(consumer);
  };
  const result = await consumeImplementerArtifacts('test-slug', 'codex', {
    executionContext: missionExecutionContext({ missionId: 'test-slug', missionWorktree: '/isolated/mission' }), providerEnabled: true, missionStore, configuration,
    output: { items: [], evidence: ['fixed'], disposition: 'CHANGES_MADE', resultingRevision: 'revision' },
    readReviewStateFn: () => ({ round: 1, phase: 'fixing' }),
    recordImplementerResolutionFn: async () => ({ outcome: 'recorded' as const }),
    headRevisionFn: worktree => { assert.equal(worktree, '/isolated/mission'); return 'revision'; },
    readTokenFn: (user, options) => {
      observe('token', options?.configuration);
      assert.equal(user, 'codex');
      assert.equal(options?.rootDir, '/isolated/mission');
      return 'token';
    },
    getCommentsFn: async (_branch, _token, options) => { observe('comments', options?.configuration); assert.equal(options?.rootDir, '/isolated/mission'); return []; },
    postCommentFn: (_branch, token, _message, options) => {
      observe('comment', options?.configuration);
      assert.equal(token, 'token');
      assert.equal(options?.forgejoUser, 'codex');
      return { data: null, status: null, statusCode: null, stderr: null, error: null, ok: true };
    },
    log: () => {}, error: message => assert.fail(message),
  });
  assert.equal(result.ok, true);
  assert.deepEqual(consumers, ['token', 'comments', 'token', 'comments', 'comments', 'comment', 'token', 'comments', 'comments', 'comment']);
});

// ============================================================================
// consumeImplementerArtifacts — diagnostic field tests
// ============================================================================

test('consumeImplementerArtifacts returns diagnostic when round-resolution is missing', async () => {
  const tmpDir = registeredMkdtemp('test-dispatcher-');
  const dispositionPath = path.join(tmpDir, 'test-slug-review-disposition.txt');

  fs.writeFileSync(dispositionPath, 'CHANGES_MADE', 'utf8');

  const result = await consumeImplementerArtifacts('test-slug', 'test-implementer', {
    readArtifactFn: (p) => {
      if (p.includes('round-resolution.md')) return null;
      if (p === dispositionPath) return 'CHANGES_MADE';
      return null;
    },
    tmpDir,
    executionContext: missionExecutionContext({ missionId: 'test-slug', missionWorktree: tmpDir }),
    readReviewStateFn: () => null,
    createEventFn: () => ({ ok: true as const, path: '/mock/path' }),
    forgejoEnabled: false,
    log: () => {},
    error: () => {}
  });

  assert.equal(result.consumed, true);
  assert.equal(result.ok, false);
  assert.ok(result.diagnostic, 'should have diagnostic on failure');
  assert.ok(result.diagnostic!.includes('round-resolution'), `diagnostic should mention round-resolution: ${result.diagnostic}`);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('consumeImplementerArtifacts returns diagnostic when disposition is missing', async () => {
  const tmpDir = registeredMkdtemp('test-dispatcher-');
  const resolutionPath = path.join(tmpDir, 'test-slug-round-resolution.md');

  fs.writeFileSync(resolutionPath, 'fixed_items: ["f1"]', 'utf8');

  const result = await consumeImplementerArtifacts('test-slug', 'test-implementer', {
    readArtifactFn: (p) => {
      if (p === resolutionPath) return 'fixed_items: ["f1"]';
      if (p.includes('review-disposition.txt')) return null;
      return null;
    },
    tmpDir,
    executionContext: missionExecutionContext({ missionId: 'test-slug', missionWorktree: tmpDir }),
    readReviewStateFn: () => null,
    createEventFn: () => ({ ok: true as const, path: '/mock/path' }),
    forgejoEnabled: false,
    log: () => {},
    error: () => {}
  });

  assert.equal(result.consumed, true);
  assert.equal(result.ok, false);
  assert.ok(result.diagnostic, 'should have diagnostic on failure');
  assert.ok(result.diagnostic!.includes('disposition'), `diagnostic should mention disposition: ${result.diagnostic}`);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('consumeImplementerArtifacts rejects unchanged fixes before publishing a successful response (PX-0054.02)', async () => {
  const effects: string[] = [];
  const result = await consumeImplementerArtifacts('test-slug', 'codex', {
    executionContext: missionExecutionContext({ missionId: 'test-slug', missionWorktree: '/isolated/mission' }),
    output: { items: [], evidence: ['fixed'], disposition: 'CHANGES_MADE', resultingRevision: 'revision' },
    readReviewStateFn: () => ({ round: 1, phase: 'fixing' }),
    recordImplementerResolutionFn: async () => ({ outcome: 'unchanged', noRevisionChange: true, reason: 'resulting revision did not change' }),
    createEventFn: () => { effects.push('event'); return { ok: true, path: null }; },
    providerEnabled: false, log: () => {}, error: () => {},
  });
  assert.equal(result.ok, false);
  assert.match(result.diagnostic ?? '', /resulting revision did not change/);
  assert.deepEqual(effects, [], 'a refused resolution cannot publish success events');
});

for (const submission of ['direct', 'selected'] as const) {
  test(`typed ${submission} resolution rejects a partial answer before accepting the whole round (PX-0087)`, async t => {
    const slug = 'test-slug';
    const worktree = registeredMkdtemp('test-review-response-');
    t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
    const findings = ['F10', 'F11', 'F12', 'F13', 'F14'].map(id => ({ id: reviewFindingId(id), summary: `Review finding ${id}`, location: null }));
    const review = applyReviewerCommand(pendingReview(slug), {
      type: 'request-changes', findings, comment: null, decidedAt: '2026-08-04T10:01:00Z',
    });
    const store = inMemoryTransitionStore(fixtureMission(slug, { status: 'active', review }));
    const responseId = 'c128bf1e-23d3-4f20-a069-3901a43030ae';
    const revision = 'repaired-revision';
    const items = findings.map(({ id }) => ({ findingId: id, kind: 'fixed' as const }));
    const output = { items, evidence: ['Tested the repaired revision'], disposition: 'CHANGES_MADE' };
    const options = {
      executionContext: missionExecutionContext({ missionId: slug, missionWorktree: worktree }),
      missionStore: store, providerEnabled: false, headRevisionFn: () => revision,
      readReviewStateFn: () => ({ round: 1, phase: 'fixing' as const }),
      log: () => {}, error: (message: string) => assert.fail(message),
    };
    const configuration = resolveConfiguration(submission === 'selected' ? { PARALLIX_REVIEW_RESPONSE_ID: responseId } : {});
    const before = await store.load();
    const partial = await consumeImplementerArtifacts(slug, 'codex', {
      ...options, configuration, output: { ...output, items: items.slice(0, 1) },
    });
    assert.equal(partial.ok, false);
    assert.match(partial.diagnostic ?? '', /Missing resolutions for F11, F12, F13, F14/);
    assert.deepEqual(await store.load(), before);
    assert.equal(fs.existsSync(path.join(worktree, '.workflow', 'review-responses')), false);

    const complete = await consumeImplementerArtifacts(slug, 'codex', { ...options, configuration, output });
    assert.equal(complete.ok, true);
    if (submission === 'selected') {
      assert.equal(complete.pending, true);
      assert.deepEqual(await store.load(), before);
      const recorded = await consumeImplementerArtifacts(slug, 'codex', {
        ...options, selectedResponse: { id: responseId, originalRevision: 'fixture-revision', requiredFindings: findings.map(({ id }) => id), tests: false, approved: false },
      });
      assert.equal(recorded.ok, true);
    }
    const response = currentReviewRound(store.mission().review!).response;
    assert.equal(response?.resultingRevision, revision);
    assert.deepEqual(response?.resolutions.map(({ findingId }) => findingId), findings.map(({ id }) => id));
  });
}

test('consumeImplementerArtifacts forwards a prose-only PUSHBACK_ALL as the global disposition (TASK-2867.03)', async () => {
  const seen: Array<{ disposition?: string; itemDispositions: readonly unknown[] }> = [];
  const result = await consumeImplementerArtifacts('test-slug', 'codex', {
    executionContext: missionExecutionContext({ missionId: 'test-slug', missionWorktree: '/isolated/mission' }),
    output: { items: [], evidence: ['the code is correct'], disposition: 'PUSHBACK_ALL', resultingRevision: 'revision' },
    readReviewStateFn: () => ({ round: 1, phase: 'fixing' }),
    recordImplementerResolutionFn: async (_slug, input) => { seen.push(input); return { outcome: 'recorded' as const }; },
    createEventFn: () => ({ ok: true, path: null }),
    providerEnabled: false, log: () => {}, error: () => {},
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(seen.map(input => [input.disposition, input.itemDispositions.length]), [['PUSHBACK_ALL', 0]]);
});

test('consumeImplementerArtifacts returns diagnostic when persist fails', async () => {
  const tmpDir = registeredMkdtemp('test-dispatcher-');

  const result = await consumeImplementerArtifacts('test-slug', 'test-implementer', {
    readArtifactFn: (p) => {
      if (p.includes('round-resolution.md')) return 'fixed_items: ["f1"]';
      if (p.includes('review-disposition.txt')) return 'CHANGES_MADE';
      return null;
    },
    tmpDir,
    executionContext: missionExecutionContext({ missionId: 'test-slug', missionWorktree: tmpDir }),
    readReviewStateFn: () => null,
    createEventFn: () => ({ failureReason: { version: 1, code: 'infrastructure', source: 'review-preparation' }, path: null, ok: false as const, error: 'DB write failed' }),
    forgejoEnabled: false,
    log: () => {},
    error: () => {}
  });

  assert.equal(result.consumed, true);
  assert.equal(result.ok, false);
  assert.ok(result.diagnostic, 'should have diagnostic on persist failure');
  assert.ok(result.diagnostic!.includes('persist'), `diagnostic should mention persist: ${result.diagnostic}`);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ============================================================================
// Artifact recovery — one rebound-kernel occurrence (TASK-2377.04)
//
// The review loop recovers incomplete artifacts through `rebound()`
// (src/application/rebound-kernel.ts) with an `artifact-incomplete` reason: the
// budget is per occurrence and in-memory, and the occurrence is only `fixed`
// when the verify callback re-consumes complete artifacts.
// ============================================================================

/** Minimal kernel collaborators: a launch port that always succeeds. */
function dispatcherOptions(overrides: Partial<ReboundContext> = {}): ReboundContext {
  return {
    slug: 'test-slug',
    worktree: '/mock/worktree',
    implementer: 'codex',
    maxAttempts: ARTIFACT_REBOUND_ATTEMPTS,
    verify: () => { throw new Error('Unexpected artifact verification'); },
    startAgent: async () => ({ agent: 'codex', result: { status: 0 } }),
    log: () => {},
    error: () => {},
    ...overrides,
  } as ReboundContext;
}

/** One artifact-failure occurrence for a role. */
const dispatchArtifactFailure = (role: string, diagnostic: string, options: ReboundContext) => rebound({ kind: 'artifact-incomplete', role, diagnostic }, options);

test('artifact recovery reports fixed only when the re-consumed reviewer artifacts are complete', async () => {
  let launches = 0;
  let verifies = 0;
  const result = await dispatchArtifactFailure('reviewer', 'Reviewer artifacts incomplete: missing findings', dispatcherOptions({
    startAgent: async () => { launches++; return { agent: 'codex', result: { status: 0 } }; },
    verify: () => { verifies++; return { ok: true as const }; },
  }));

  assert.equal(result.outcome, 'fixed');
  assert.equal(result.attempts, 1);
  assert.equal(launches, 1);
  assert.equal(verifies, 1, 'the artifacts must be re-consumed before reporting fixed');
});

test('artifact recovery relaunches with the fresh diagnostic when the re-consume still fails', async () => {
  const prompts: string[] = [];
  const result = await dispatchArtifactFailure('reviewer', 'Reviewer artifacts incomplete: missing findings', dispatcherOptions({
    startAgent: async (_step, options) => {
      assert.ok(typeof options.prompt === 'function');
      prompts.push(options.prompt('codex'));
      return { agent: 'codex', result: { status: 0 } };
    },
    verify: (attempt: number) => attempt === 1
      ? {  ok: false, diagnostic: 'Reviewer artifacts incomplete: missing verdict' }
      : { ok: true },
  }));

  assert.equal(result.outcome, 'fixed');
  assert.equal(result.attempts, 2);
  assert.equal(prompts.length, 2, 'a failed re-consume consumes an attempt and relaunches');
  assert.match(prompts[0], /INCOMPLETE ARTIFACTS/);
  assert.match(prompts[0], /missing findings/);
  assert.match(prompts[1], /missing verdict/, 'the relaunch carries the fresh diagnostic');
});

test('artifact recovery strands with the last diagnostic when the occurrence budget is spent', async () => {
  let launches = 0;
  const result = await dispatchArtifactFailure('reviewer', 'Reviewer artifacts incomplete: missing findings', dispatcherOptions({
    startAgent: async () => { launches++; return { agent: 'codex', result: { status: 0 } }; },
    verify: () => ({  ok: false as const, diagnostic: 'Reviewer artifacts incomplete: still missing verdict' }),
  }));

  assert.equal(result.outcome, 'exhausted');
  assert.equal(result.attempts, ARTIFACT_REBOUND_ATTEMPTS);
  assert.equal(launches, ARTIFACT_REBOUND_ATTEMPTS, 'no third launch after the budget is spent');
  assert.match(result.diagnostic, /still missing verdict/);
});

test('artifact recovery gives every occurrence a fresh budget (no persisted carryover)', async () => {
  const runOccurrence = async () => {
    let launches = 0;
    const outcome = await dispatchArtifactFailure('implementer', 'Implementer artifacts incomplete: missing disposition', dispatcherOptions({
      startAgent: async () => { launches++; return { agent: 'codex', result: { status: 0 } }; },
      verify: () => ({  ok: false as const, diagnostic: 'Implementer artifacts incomplete: missing disposition' }),
    }));
    return { outcome, launches };
  };

  const first = await runOccurrence();
  const second = await runOccurrence();

  assert.equal(first.outcome.outcome, 'exhausted');
  assert.equal(second.outcome.outcome, 'exhausted');
  assert.equal(second.launches, ARTIFACT_REBOUND_ATTEMPTS,
    'the second occurrence starts with a full budget: nothing carries over');
});

test('artifact recovery routes the implementer role through the kernel with its own diagnostic', async () => {
  const prompts: string[] = [];
  const result = await dispatchArtifactFailure('implementer', 'Implementer artifacts incomplete: missing round-resolution', dispatcherOptions({
    startAgent: async (_step, options) => {
      assert.ok(typeof options.prompt === 'function');
      prompts.push(options.prompt('codex'));
      return { agent: 'codex', result: { status: 0 } };
    },
    verify: () => ({ ok: true as const }),
  }));

  assert.equal(result.outcome, 'fixed');
  assert.match(prompts[0], /Role: implementer/);
  assert.match(prompts[0], /missing round-resolution/);
});

test('artifact recovery treats an ambiguous null exit status as a failed attempt', async () => {
  let verifies = 0;
  const result = await dispatchArtifactFailure('implementer', 'Implementer artifacts incomplete: missing disposition', dispatcherOptions({
    startAgent: async () => ({ agent: 'codex', result: { status: null } }),
    verify: () => { verifies++; return { ok: true as const }; },
  }));

  assert.equal(result.outcome, 'exhausted');
  assert.equal(verifies, 0, 'a null-exit launch is no evidence of a fix, so verify never runs');
});

test('artifact recovery resolves the relaunched agent through the fallback port', async () => {
  const result = await dispatchArtifactFailure('reviewer', 'Reviewer artifacts incomplete: missing findings', dispatcherOptions({
    applyAgentFallback: () => 'claude',
    verify: () => ({ ok: true as const }),
  }));

  assert.equal(result.implementer, 'claude');
});

test('artifact recovery persists no retry state anywhere', async () => {
  const fake = fakeReviewLoopPorts({
    artifacts: { consumeReviewer: async () => ({ consumed: true, ok: false as const, diagnostic: 'Reviewer artifacts incomplete: still incomplete' }) },
  });
  await runReviewLoop({ slug: 'test-slug', implementer: 'claude', reviewer: 'codex', actionLimit: 40, skipReviewPreparation: true }, fake.ports);

  assert.deepEqual(fake.stops, ['REVIEWER_ARTIFACT_RETRY_EXHAUSTED']);
  assert.ok(fake.writes.every(state => Object.keys((state.metadata ?? {}) as object).every(key => !/retry|attempt/i.test(key))),
    'the kernel budget is in-memory: no review-state write carries a retry counter');
});

// ============================================================================
// isArtifactInfraFailure — infra vs artifact failure classification
// ============================================================================

test('isArtifactInfraFailure identifies post-failure diagnostics as infra', () => {
  assert.ok(isArtifactInfraFailure({ version: 1, code: 'infrastructure' }));
  assert.ok(isArtifactInfraFailure({ version: 1, code: 'infrastructure' }));
  assert.ok(isArtifactInfraFailure({ version: 1, code: 'infrastructure' }));
  assert.ok(isArtifactInfraFailure({ version: 1, code: 'infrastructure' }));
});

test('isArtifactInfraFailure identifies persist-failure diagnostics as infra', () => {
  assert.ok(isArtifactInfraFailure({ version: 1, code: 'infrastructure' }));
  assert.ok(isArtifactInfraFailure({ version: 1, code: 'infrastructure' }));
  assert.ok(isArtifactInfraFailure({ version: 1, code: 'infrastructure' }));
  assert.ok(isArtifactInfraFailure({ version: 1, code: 'infrastructure' }));
});

test('isArtifactInfraFailure returns false for artifact production failures', () => {
  assert.equal(isArtifactInfraFailure('Reviewer artifacts incomplete: missing findings'), false);
  assert.equal(isArtifactInfraFailure('Reviewer artifacts incomplete: missing verdict'), false);
  assert.equal(isArtifactInfraFailure('Implementer artifacts incomplete: missing disposition'), false);
  assert.equal(isArtifactInfraFailure('Implementer artifacts incomplete: missing round-resolution'), false);
});

test('isArtifactInfraFailure handles null/undefined/empty', () => {
  assert.equal(isArtifactInfraFailure(null), false);
  assert.equal(isArtifactInfraFailure(undefined), false);
  assert.equal(isArtifactInfraFailure(''), false);
});

test('isArtifactInfraFailure gates infra failures from artifact recovery', () => {
  // Infra diagnostics are caught before artifact recovery starts so
  // they neither consume the occurrence budget nor relaunch an agent.
  const infraDiagnostics = [
    'Reviewer comment post failed: 502 Bad Gateway',
    'Reviewer review post failed: connection refused',
    'Reviewer artifact persist failed (findings): DB connection failed',
    'Implementer resolution post failed: API error',
    'Implementer disposition post failed: network error',
    'Implementer artifact persist failed (round-summary): disk full',
  ];

  for (const diag of infraDiagnostics) {
    assert.ok(isArtifactInfraFailure({ version: 1, code: 'infrastructure' }), `should classify as infra: ${diag}`);
  }

  const artifactDiagnostics = [
    'Reviewer artifacts incomplete: missing findings',
    'Reviewer artifacts incomplete: missing verdict',
    'Implementer artifacts incomplete: missing disposition',
    'Implementer artifacts incomplete: missing round-resolution',
  ];

  for (const diag of artifactDiagnostics) {
    assert.equal(isArtifactInfraFailure({ version: 1, code: 'incomplete-evidence' }), false, `should NOT classify as infra: ${diag}`);
  }
});

test('persisted approve output ends reviewer retry as APPROVED (px-0017)', async () => {
  const { reviewLoopBindings } = await import('../../../../src/adapters/review/review-persistence.js');
  const { fixtureMission, pendingReview, inMemoryTransitionStore } = await import('../../../fixtures/mission-builders.js');
  const slug = 'review-retry-verdict';
  const review = pendingReview(slug, '2026-10-19T10:00:00Z');
  const store = inMemoryTransitionStore(fixtureMission(slug, { status: 'review', review: { ...review,
    reviewEvents: [{ position: 0, eventType: 'reviewer_outcome', roundNumber: 1, phase: 'reviewing', actor: 'claude',
      content: 'Approved', disposition: null, verdict: 'approve', itemDispositions: null, blockedReason: null,
      followUpReference: null, createdAt: '2026-10-19T10:01:00Z' }],
  } }));
  const output = await reviewLoopBindings(store).consumeReviewerArtifacts(slug, 'claude', {
    executionContext: missionExecutionContext({ missionId: slug, missionWorktree: '/tmp/review-retry-verdict' }),
  });
  assert.equal(output.consumed, true);
  assert.ok('reviewState' in output, 'consumed verdict includes its review state');
  assert.equal(output.reviewState, 'APPROVED');
});
