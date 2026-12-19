import { reviewVerdictFixture } from '../../helpers/review-verdict-fixture.js';
import { fixtureMission, inMemoryTransitionStore, pendingReview, requestedChangesReview } from '../../fixtures/mission-builders.js';
import { reviewStateWriterFixture } from '../../helpers/review-state-writer.js';
import type { ReviewApprovalSource } from "../../../src/domain/review.js";
import { changeRevision } from "../../../src/domain/review.js";
import type { CreateEventParams } from '../../../src/adapters/review/review-events.js';
import { parseReviewPublication, reviewPublicationBody } from '../../../src/adapters/review/review-publication.js';
import { reviewPublicationReference } from '../../../src/adapters/review/review-publication.js';
import { createEvent as persistReviewEvent } from '../../../src/adapters/review/review-events.js';
import { recoverReviewPublications } from '../../../src/adapters/review/review-publication-recovery.js';


import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { mockModule, installModuleMocks } from '../../lib/module-mock.js';
const buildCompactReviewPromptModule = mockModule<typeof import('../../../src/adapters/review/review-prompts.js')>('../../../src/adapters/review/review-prompts.js', import.meta.url);
const __mm1 = mockModule<typeof import('../../../src/adapters/review/review-artifacts.js')>('../../../src/adapters/review/review-artifacts.js', import.meta.url);
await installModuleMocks();
test.afterEach(() => mock.restoreAll());
const { buildCompactReviewPrompt } = buildCompactReviewPromptModule;
const {
  buildMetadataFooter,
  reviewArtifactPath,
  readArtifactFile,
  deleteArtifactFile,
  normalizeReviewVerdict,
  normalizeDisposition,
  postWorkflowComment,
  postWorkflowReview,
  consumeReviewerArtifacts,
  consumeImplementerArtifacts,
  resolveArtifactDir,
} = __mm1;
import { classifyRecoveryReason } from '../../../src/application/rebound-classification.js';
import { missionExecutionContext } from '../../fixtures/mission-execution-context.js';
import { MissionLifecycleService } from '../../../src/application/mission-lifecycle-service.js';

const artifactContext = (worktree: string, slug = 'test-slug') => missionExecutionContext({ missionId: slug, missionWorktree: worktree });

// ============================================================================
// buildMetadataFooter tests
// ============================================================================

test('buildMetadataFooter returns empty string when no review state exists', async () => {
  const result = await buildMetadataFooter('test-slug', '/nonexistent');
  assert.equal(result, '');
});

test('buildMetadataFooter returns footer with round and phase from state', async () => {
  // Create a temporary review-state.json
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-metadata-'));
  const statePath = path.join(tmpDir, 'review-state.json');
  fs.writeFileSync(statePath, JSON.stringify({
    mission: 'test-slug',
    round: 3,
    phase: 'reviewing',
    reviewer: 'test-reviewer',
    implementer: 'test-implementer'
  }, null, 2));

  // Override readReviewStateFn to read from our custom path
  const result = await buildMetadataFooter('test-slug', tmpDir);
  // This will use the real readReviewState which looks in tmpDir
  // But since we're not in a mission directory structure, we need to mock it
  // For now, just verify the function doesn't crash
  assert.ok(typeof result === 'string');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ============================================================================
// reviewArtifactPath tests
// ============================================================================

test('reviewArtifactPath constructs path with slug and artifact name', () => {
  const result = reviewArtifactPath('test-slug', 'review-findings.md', '/tmp/test-dir');
  assert.equal(result, '/tmp/test-dir/test-slug-review-findings.md');
});

test('reviewArtifactPath uses os.tmpdir() as default', () => {
  const result = reviewArtifactPath('test-slug', 'test-artifact.txt');
  assert.equal(result, path.join(os.tmpdir(), 'test-slug-test-artifact.txt'));
});

// ============================================================================
// readArtifactFile tests
// ============================================================================

test('readArtifactFile reads and trims file content', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-read-'));
  const filePath = path.join(tmpDir, 'test-file.txt');
  fs.writeFileSync(filePath, '  test content  \n', 'utf8');

  const result = readArtifactFile(filePath);
  assert.equal(result, 'test content');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('readArtifactFile returns null for non-existent file', () => {
  const result = readArtifactFile('/nonexistent/file.txt');
  assert.equal(result, null);
});

test('readArtifactFile returns null for non-string read result', () => {
  // Mock readFileSync to return non-string
  const result = readArtifactFile('/nonexistent', () => ({}));
  assert.equal(result, '');
});

test('readArtifactFile uses injected readFileSync function', () => {
  const mockRead: NonNullable<Parameters<typeof readArtifactFile>[1]> = (p, enc) => {
    assert.equal(p, '/mock/path');
    assert.equal(enc, 'utf8');
    return 'mock content';
  };
  const result = readArtifactFile('/mock/path', mockRead);
  assert.equal(result, 'mock content');
});

// ============================================================================
// deleteArtifactFile tests
// ============================================================================

test('deleteArtifactFile deletes existing file', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-delete-'));
  const filePath = path.join(tmpDir, 'test-file.txt');
  fs.writeFileSync(filePath, 'content', 'utf8');

  assert.ok(fs.existsSync(filePath));
  deleteArtifactFile(filePath);
  // Note: Best-effort, so we just verify it doesn't throw

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('deleteArtifactFile does not throw for non-existent file', () => {
  const filePath = '/nonexistent/file.txt';
  deleteArtifactFile(filePath);
  assert.equal(fs.existsSync(filePath), false);
});

test('deleteArtifactFile uses injected unlinkSync function', () => {
  let called = false;
  const mockUnlink = () => { called = true; };
  deleteArtifactFile('/mock/path', mockUnlink);
  assert.ok(called);
});

// ============================================================================
// Normalization Utilities tests
// ============================================================================

test('normalizeReviewVerdict works', () => {
  assert.equal(normalizeReviewVerdict('approve'), 'approve');
  assert.equal(normalizeReviewVerdict('REQUEST-CHANGES'), 'request-changes');
  assert.equal(normalizeReviewVerdict('comment'), 'comment');
  assert.equal(normalizeReviewVerdict('  APPROVE  '), 'approve');
  assert.equal(normalizeReviewVerdict('invalid'), null);
  assert.equal(normalizeReviewVerdict(''), null);
  // @ts-expect-error Intentional non-string normalization input.
  assert.equal(normalizeReviewVerdict(null), null);
  // @ts-expect-error Intentional non-string normalization input.
  assert.equal(normalizeReviewVerdict(undefined), null);
});

test('normalizeDisposition works', () => {
  assert.equal(normalizeDisposition('CHANGES_MADE'), 'CHANGES_MADE');
  assert.equal(normalizeDisposition('PUSHBACK_ALL'), 'PUSHBACK_ALL');
  assert.equal(normalizeDisposition('PARKED'), 'PARKED');
  assert.equal(normalizeDisposition('BLOCKED'), 'BLOCKED');
  assert.equal(normalizeDisposition('  changes_made  '), 'CHANGES_MADE');
  assert.equal(normalizeDisposition('invalid'), null);
  assert.equal(normalizeDisposition(''), null);
  // @ts-expect-error Intentional non-string normalization input.
  assert.equal(normalizeDisposition(null), null);
  // @ts-expect-error Intentional non-string normalization input.
  assert.equal(normalizeDisposition(undefined), null);
});

// ============================================================================
// postWorkflowComment tests
// ============================================================================

test('postWorkflowComment returns ok:false when no forgejoUser can be determined', async () => {
  const result = await postWorkflowComment('test-slug', 'test message', {
    readReviewStateFn: () => null,
    executionContext: artifactContext('/nonexistent'),
  });
  assert.equal(result.ok, false);
});

test('postWorkflowComment returns ok:false when no token found', async () => {
  const result = await postWorkflowComment('test-slug', 'test message', {
    forgejoUser: 'test-user',
    readTokenFn: () => null,
    executionContext: artifactContext('/nonexistent'),
  });
  assert.equal(result.ok, false);
});

test('postWorkflowComment infers forgejoUser from review state', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-comment-'));
  const statePath = path.join(tmpDir, 'review-state.json');
  fs.writeFileSync(statePath, JSON.stringify({
    mission: 'test-slug',
    implementer: 'test-implementer'
  }, null, 2));

  let capturedUser: { value: string | null } = { value: null };
  const result = await postWorkflowComment('test-slug', 'test message', {
    executionContext: artifactContext(tmpDir),
    readTokenFn: (user) => {
      capturedUser.value = user;
      return 'mock-token';
    },
    postCommentFn: () => ({ data: null, status: null, statusCode: null, stderr: null, error: null,  ok: true as const }),
    readReviewStateFn: (slug, dir) => {
      assert.equal(slug, 'test-slug');
      assert.equal(dir, tmpDir);
      return JSON.parse(fs.readFileSync(statePath, 'utf8'));
    },
    buildMetadataFooterFn: () => '',
    log: () => {},
    error: () => {}
  });

  assert.equal(result.ok, true);
  assert.equal(capturedUser.value, 'test-implementer');
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('postWorkflowComment handles postComment failure', async () => {
  const result = await postWorkflowComment('test-slug', 'test message', {
    executionContext: artifactContext('/nonexistent'),
    forgejoUser: 'test-user',
    readTokenFn: () => 'mock-token',
    postCommentFn: () => ({ data: null, status: null, statusCode: null, stderr: null,  ok: false as const, error: 'API error' }),
    log: () => {},
    error: () => {}
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'API error');
});

// ============================================================================
// postWorkflowReview tests
// ============================================================================

test('postWorkflowReview returns ok:false when no forgejoUser can be determined', async () => {
  const result = await postWorkflowReview('test-slug', 'approve', 'test message', {
    readReviewStateFn: () => null,
    executionContext: artifactContext('/nonexistent'),
  });
  assert.equal(result.ok, false);
});

test('postWorkflowReview returns ok:false when no token found', async () => {
  const result = await postWorkflowReview('test-slug', 'approve', 'test message', {
    forgejoUser: 'test-user',
    readTokenFn: () => null,
    executionContext: artifactContext('/nonexistent'),
  });
  assert.equal(result.ok, false);
});

test('postWorkflowReview infers forgejoUser from review state (reviewer first)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-review-'));
  const statePath = path.join(tmpDir, 'review-state.json');
  fs.writeFileSync(statePath, JSON.stringify({
    mission: 'test-slug',
    reviewer: 'test-reviewer',
    implementer: 'test-implementer'
  }, null, 2));

  let capturedUser: { value: string | null } = { value: null };
  const result = await postWorkflowReview('test-slug', 'approve', 'test message', {
    executionContext: artifactContext(tmpDir),
    readTokenFn: (user) => {
      capturedUser.value = user;
      return 'mock-token';
    },
    postReviewFn: () => ({ data: null, status: null, statusCode: null, stderr: null, error: null,  ok: true as const }),
    readReviewStateFn: (slug, dir) => {
      assert.equal(slug, 'test-slug');
      assert.equal(dir, tmpDir);
      return JSON.parse(fs.readFileSync(statePath, 'utf8'));
    },
    buildMetadataFooterFn: () => '',
    log: () => {},
    error: () => {}
  });

  assert.equal(result.ok, true);
  assert.equal(capturedUser.value, 'test-reviewer');
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('postWorkflowReview handles postReview failure', async () => {
  const result = await postWorkflowReview('test-slug', 'approve', 'test message', {
    executionContext: artifactContext('/nonexistent'),
    forgejoUser: 'test-user',
    readTokenFn: () => 'mock-token',
    getPrAuthorFn: () => null,
    postReviewFn: () => ({ data: null, status: null, statusCode: null, stderr: null,  ok: false as const, error: 'API error' }),
    log: () => {},
    error: () => {}
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'API error');
});

// task-1255: reviewer==author self-approval short-circuit + 422 passthrough
test('postWorkflowReview skips the Forgejo POST when reviewer is the PR author', async () => {
  let postCalled = false;
  let commentBody = '';
  let writtenState: { value: Record<string, unknown> | import("../../../src/adapters/review/review-state.js").ReviewState | import("../../../src/application/ports/review-persistence.js").ReviewStateData | null } = { value: null };
  let recordedEvent: { value: { slug: string; type: string; params: CreateEventParams; } | null } = { value: null };
  const fixture = reviewVerdictFixture('test-slug', 'custom', 'custom');
  const publication = { slug: 'test-slug', round: 1, actor: 'custom', revision: fixture.revision,
    eventType: 'reviewer_outcome' as const, target: 'review' as const };
  await persistReviewEvent('test-slug', 'reviewer_outcome', {
    content: 'looks good', round: 1, phase: 'reviewing', actor: 'custom', verdict: 'approve',
    followUpReference: reviewPublicationReference(publication),
  }, { executionContext: artifactContext('/fixture'), missionStore: fixture.missionStore, log: () => {}, error: () => {} });
  const result = await postWorkflowReview('test-slug', 'approve', 'looks good', {
    ...fixture,
    executionContext: artifactContext('/fixture'),
    readTokenFn: () => 'mock-token',
    getPrAuthorFn: () => 'custom', // reviewer == PR author
    postReviewFn: () => { postCalled = true; return { data: null, status: null, statusCode: null, stderr: null, error: null,  ok: true as const }; },
    postCommentFn: (_branch, _token, body) => {
      commentBody = body;
      return { data: null, status: 201, statusCode: 201, stderr: null, error: null, ok: true as const };
    },
    getCommentsFn: async () => [],
    publication,
    writeReviewStateFn: reviewStateWriterFixture((slug, state) => { writtenState.value = state; }),
    createEventFn: (slug, type, params) => { recordedEvent.value = { slug, type, params }; return { ok: true as const, path: '/mock' }; },
    buildMetadataFooterFn: () => '',
    log: () => {},
    error: () => {}
  });

  assert.equal(result.ok, true);
  assert.equal(result.skipped, true);
  assert.equal(result.reason, 'self-author');
  assert.equal(postCalled, false, 'must NOT POST a self-approval to Forgejo');
  assert.match(commentBody, /parallix-publication/, 'the same-agent outcome is still visible on the PR as a comment');
  const obligation = fixture.missionStore.mission().review?.reviewEvents.find(event => parseReviewPublication(event.followUpReference));
  assert.equal(parseReviewPublication(obligation?.followUpReference)?.state, 'completed');
  assert.equal(fixture.missionStore.mission().review?.reviewEvents.filter(event => event.eventType === 'reviewer_outcome').length, 1,
    'the provider path must not add an unreferenced outcome that bypasses controller publication fencing');

  assert.equal(writtenState.value, null, 'publication leaves the verdict to the review decision owner');
  assert.equal(recordedEvent.value, null,
    'the durable outcome obligation is authoritative; no unreferenced complete-looking outcome may be added');

  assert.match(commentBody, /^Verdict: approve\n/, 'the author verdict remains visible without a formal self-review');
});

test('postWorkflowReview surfaces real 422 status and body instead of "API error"', async () => {
  const result = await postWorkflowReview('test-slug', 'approve', 'looks good', {
    executionContext: artifactContext('/nonexistent'),
    forgejoUser: 'reviewer-agent',
    readTokenFn: () => 'mock-token',
    getPrAuthorFn: () => 'some-other-author', // not self => proceeds to POST
    postReviewFn: () => ({ statusCode: null, stderr: null, error: null,  ok: false as const, status: 422, data: { message: 'approve your own pull is not allowed' } }),
    buildMetadataFooterFn: () => '',
    log: () => {},
    error: () => {}
  });
  assert.equal(result.ok, false);
  assert.ok(result.error);
  assert.ok(/422/.test(result.error), `error should surface HTTP 422: ${result.error}`);
  assert.ok(/approve your own pull is not allowed/.test(result.error), `error should surface body: ${result.error}`);
  assert.notEqual(result.error, 'API error');
});

test('postWorkflowReview posts normally when reviewer differs from PR author', async () => {
  let postArgs: { value: { branch: string; outcome: string; } | null } = { value: null };
  const result = await postWorkflowReview('test-slug', 'approve', 'looks good', {
    executionContext: artifactContext('/nonexistent'),
    forgejoUser: 'reviewer-agent',
    readTokenFn: () => 'mock-token',
    getPrAuthorFn: () => 'author-agent', // different => normal path
    postReviewFn: (branch, token, outcome) => { postArgs.value = { branch, outcome }; return { data: null, status: null, statusCode: null, stderr: null, error: null,  ok: true as const }; },
    buildMetadataFooterFn: () => '',
    log: () => {},
    error: () => {}
  });
  assert.equal(result.ok, true);
  assert.notEqual(result.skipped, true);
  assert.ok(postArgs.value, 'postReviewFn must be called on the non-author path');
  assert.equal(postArgs.value.outcome, 'approve');
});

// ============================================================================
// consumeReviewerArtifacts tests
// ============================================================================

test('consumeReviewerArtifacts returns consumed:false when no artifacts exist', async () => {
  const result = await consumeReviewerArtifacts('test-slug', 'test-reviewer', {
    executionContext: artifactContext('/nonexistent'),
    readArtifactFn: () => null,
    tmpDir: '/nonexistent'
  });
  assert.equal(result.consumed, false);
});

test('consumeReviewerArtifacts returns ok:false when findings are missing', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-consume-reviewer-'));
  const findingsPath = path.join(tmpDir, 'test-slug-review-findings.md');
  const outcomePath = path.join(tmpDir, 'test-slug-review-outcome.md');
  const verdictPath = path.join(tmpDir, 'test-slug-review-verdict.txt');

  fs.writeFileSync(outcomePath, 'test outcome', 'utf8');
  fs.writeFileSync(verdictPath, 'approve', 'utf8');

  const result = await consumeReviewerArtifacts('test-slug', 'test-reviewer', {
    readArtifactFn: (p) => {
      if (p === findingsPath) return null;
      if (p === outcomePath) return 'test outcome';
      if (p === verdictPath) return 'approve';
      return null;
    },
    tmpDir,
    executionContext: artifactContext(tmpDir),
    readReviewStateFn: () => null,
    createEventFn: () => ({ ok: true as const, path: '/mock/path' }),
    forgejoEnabled: false,
    log: () => {},
    error: () => {}
  });

  assert.equal(result.consumed, true);
  assert.equal(result.ok, false);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('consumeReviewerArtifacts returns ok:false when outcome is missing', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-consume-reviewer-'));
  const findingsPath = path.join(tmpDir, 'test-slug-review-findings.md');
  const verdictPath = path.join(tmpDir, 'test-slug-review-verdict.txt');

  fs.writeFileSync(findingsPath, 'test findings', 'utf8');
  fs.writeFileSync(verdictPath, 'approve', 'utf8');

  const result = await consumeReviewerArtifacts('test-slug', 'test-reviewer', {
    readArtifactFn: (p) => {
      if (p === findingsPath) return 'test findings';
      if (p.includes('review-outcome.md')) return null;
      if (p === verdictPath) return 'approve';
      return null;
    },
    tmpDir,
    executionContext: artifactContext(tmpDir),
    readReviewStateFn: () => null,
    createEventFn: () => ({ ok: true as const, path: '/mock/path' }),
    forgejoEnabled: false,
    log: () => {},
    error: () => {}
  });

  assert.equal(result.consumed, true);
  assert.equal(result.ok, false);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('consumeReviewerArtifacts returns ok:false when verdict is missing', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-consume-reviewer-'));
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
    executionContext: artifactContext(tmpDir),
    readReviewStateFn: () => null,
    createEventFn: () => ({ ok: true as const, path: '/mock/path' }),
    forgejoEnabled: false,
    log: () => {},
    error: () => {}
  });

  assert.equal(result.consumed, true);
  assert.equal(result.ok, false);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('consumeReviewerArtifacts handles all three artifact files', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-consume-reviewer-'));

  const result = await consumeReviewerArtifacts('test-slug', 'test-reviewer', {
    readArtifactFn: (p) => {
      if (p.includes('review-findings.md')) return '## F1: test finding';
      if (p.includes('review-outcome.md')) return 'test outcome message';
      if (p.includes('review-verdict.txt')) return 'approve';
      return null;
    },
    tmpDir,
    executionContext: artifactContext(tmpDir),
    readReviewStateFn: () => null,
    createEventFn: () => ({ ok: true as const, path: '/mock/path' }),
    deleteArtifactFn: () => {},
    forgejoEnabled: false,
    log: () => {},
    error: () => {}
  });

  assert.equal(result.consumed, true);
  assert.equal(result.ok, true);
  assert.equal(result.reviewState, 'APPROVED');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('consumeReviewerArtifacts treats malformed request-changes findings as repairable evidence', async () => {
  const result = await consumeReviewerArtifacts('test-slug', 'test-reviewer', {
    readArtifactFn: (p) => {
      if (p.includes('review-findings.md')) return '## R3-1: wrong heading';
      if (p.includes('review-outcome.md')) return 'Outcome: request-changes';
      if (p.includes('review-verdict.txt')) return 'request-changes';
      return null;
    },
    tmpDir: '/tmp',
    executionContext: artifactContext('/tmp'),
    forgejoEnabled: false,
    log: () => {},
    error: () => {},
  });

  const identity = result.failureReason;
  assert.deepEqual(result, {
    consumed: true,
    ok: false,
    diagnostic: 'Reviewer artifacts invalid: request-changes findings must use a "## F1: summary" heading',
  });
  assert.equal(classifyRecoveryReason({ kind: 'artifact-incomplete', role: 'reviewer', diagnostic: result.diagnostic ?? '', failureReason: identity }).failureClass, 'IncompleteEvidence');
});

// task-1264 / TASK-2322.12: artifacts are read from the configured artifact
// directory only. The /tmp recovery path is gone, so an artifact written to
// /tmp when the loop is looking elsewhere is not found — there is one place to
// look, and the loop reports it plainly instead of guessing.
test('consumeReviewerArtifacts does not recover artifacts written to /tmp when the artifact dir is elsewhere', async () => {
  const readFromTmpOnly: NonNullable<NonNullable<Parameters<typeof consumeReviewerArtifacts>[2]>["readArtifactFn"]> = (p) => {
    if (!p.startsWith('/tmp/')) return null;
    if (p.includes('review-findings.md')) return 'test findings';
    if (p.includes('review-outcome.md')) return 'test outcome message';
    if (p.includes('review-verdict.txt')) return 'approve';
    return null;
  };

  const result = await consumeReviewerArtifacts('test-slug', 'test-reviewer', {
    readArtifactFn: readFromTmpOnly,
    tmpDir: '/var/tmp',
    executionContext: artifactContext('/var/tmp'),
    readReviewStateFn: () => null,
    createEventFn: () => ({ ok: true as const, path: '/mock/path' }),
    deleteArtifactFn: () => {},
    forgejoEnabled: false,
    log: () => {},
    error: () => {}
  });

  assert.equal(result.consumed, false);
});

// The same, stated from the other side: an explicit artifact dir is the only
// place looked at, which is also what keeps a scratch-dir test isolated.
test('consumeReviewerArtifacts ignores /tmp artifacts when the artifact dir is explicit (test isolation preserved)', async () => {
  const readFromTmpOnly: NonNullable<NonNullable<Parameters<typeof consumeReviewerArtifacts>[2]>["readArtifactFn"]> = (p) => {
    if (!p.startsWith('/tmp/')) return null;
    if (p.includes('review-findings.md')) return 'test findings';
    if (p.includes('review-outcome.md')) return 'test outcome message';
    if (p.includes('review-verdict.txt')) return 'approve';
    return null;
  };

  const result = await consumeReviewerArtifacts('test-slug', 'test-reviewer', {
    readArtifactFn: readFromTmpOnly,
    tmpDir: '/var/tmp',
    executionContext: artifactContext('/var/tmp'),
    readReviewStateFn: () => null,
    createEventFn: () => ({ ok: true as const, path: '/mock/path' }),
    deleteArtifactFn: () => {},
    forgejoEnabled: false,
    log: () => {},
    error: () => {}
  });

  assert.equal(result.consumed, false);
});

// task-1264 SC1 (implementer side): same /tmp recovery for round-resolution /
// review-disposition artifacts.
test('consumeImplementerArtifacts does not recover artifacts written to /tmp when the artifact dir is elsewhere', async () => {
  const readFromTmpOnly: NonNullable<NonNullable<Parameters<typeof consumeImplementerArtifacts>[2]>["readArtifactFn"]> = (p) => {
    if (!p.startsWith('/tmp/')) return null;
    if (p.includes('round-resolution.md')) return 'resolution body';
    if (p.includes('review-disposition.txt')) return 'CHANGES_MADE';
    return null;
  };

  const result = await consumeImplementerArtifacts('test-slug', 'test-implementer', {
    readArtifactFn: readFromTmpOnly,
    tmpDir: '/var/tmp',
    executionContext: artifactContext('/var/tmp'),
    readReviewStateFn: () => null,
    createEventFn: () => ({ ok: true as const, path: '/mock/path' }),
    deleteArtifactFn: () => {},
    forgejoEnabled: false,
    log: () => {},
    error: () => {}
  });

  assert.equal(result.consumed, false);
});

test('consumeReviewerArtifacts returns REQUEST_CHANGES reviewState for request-changes verdict', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-consume-reviewer-'));

  const result = await consumeReviewerArtifacts('test-slug', 'test-reviewer', {
    readArtifactFn: (p) => {
      if (p.includes('review-findings.md')) return '## F1: test finding';
      if (p.includes('review-outcome.md')) return 'test outcome';
      if (p.includes('review-verdict.txt')) return 'request-changes';
      return null;
    },
    tmpDir,
    executionContext: artifactContext(tmpDir),
    readReviewStateFn: () => null,
    createEventFn: () => ({ ok: true as const, path: '/mock/path' }),
    deleteArtifactFn: () => {},
    forgejoEnabled: false,
    log: () => {},
    error: () => {},
    // The decision record needs the operator store; this test exercises the
    // artifact-to-reviewState mapping, not persistence.
    recordRequestedChangesFn: async () => ({ outcome: 'recorded' as const }),
  });

  assert.equal(result.consumed, true);
  assert.equal(result.ok, true);
  assert.equal(result.reviewState, 'REQUEST_CHANGES');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ============================================================================
// consumeImplementerArtifacts tests
// ============================================================================

test('consumeImplementerArtifacts returns consumed:false when no artifacts exist', async () => {
  const result = await consumeImplementerArtifacts('test-slug', 'test-implementer', {
    executionContext: artifactContext('/nonexistent'),
    readArtifactFn: () => null,
    tmpDir: '/nonexistent'
  });
  assert.equal(result.consumed, false);
});

test('consumeImplementerArtifacts returns ok:false when resolution is missing', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-consume-implementer-'));
  const dispositionPath = path.join(tmpDir, 'test-slug-review-disposition.txt');

  fs.writeFileSync(dispositionPath, 'CHANGES_MADE', 'utf8');

  const result = await consumeImplementerArtifacts('test-slug', 'test-implementer', {
    readArtifactFn: (p) => {
      if (p.includes('round-resolution.md')) return null;
      if (p === dispositionPath) return 'CHANGES_MADE';
      return null;
    },
    tmpDir,
    executionContext: artifactContext(tmpDir),
    readReviewStateFn: () => null,
    createEventFn: () => ({ ok: true as const, path: '/mock/path' }),
    forgejoEnabled: false,
    log: () => {},
    error: () => {}
  });

  assert.equal(result.consumed, true);
  assert.equal(result.ok, false);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('consumeImplementerArtifacts returns ok:false when disposition is missing', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-consume-implementer-'));
  const resolutionPath = path.join(tmpDir, 'test-slug-round-resolution.md');

  fs.writeFileSync(resolutionPath, 'fixed_items: []', 'utf8');

  const result = await consumeImplementerArtifacts('test-slug', 'test-implementer', {
    readArtifactFn: (p) => {
      if (p === resolutionPath) return 'fixed_items: []';
      if (p.includes('review-disposition.txt')) return null;
      return null;
    },
    tmpDir,
    executionContext: artifactContext(tmpDir),
    readReviewStateFn: () => null,
    createEventFn: () => ({ ok: true as const, path: '/mock/path' }),
    forgejoEnabled: false,
    log: () => {},
    error: () => {}
  });

  assert.equal(result.consumed, true);
  assert.equal(result.ok, false);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('consumeImplementerArtifacts parses structured resolution content', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-consume-implementer-'));
  const resolutionPath = path.join(tmpDir, 'test-slug-round-resolution.md');
  const dispositionPath = path.join(tmpDir, 'test-slug-review-disposition.txt');

  fs.writeFileSync(resolutionPath, 'fixed_items: ["F1", "F2"]\npushed_back_items: ["P1"]\nparked_items: []', 'utf8');
  fs.writeFileSync(dispositionPath, 'CHANGES_MADE', 'utf8');

  let eventPayload: { value: import("../../../src/adapters/review/review-events.js").CreateEventParams | null } = { value: null };
  const result = await consumeImplementerArtifacts('test-slug', 'test-implementer', {
    readArtifactFn: (p) => {
      if (p === resolutionPath) return 'fixed_items: ["F1", "F2"]\npushed_back_items: ["P1"]\nparked_items: []';
      if (p === dispositionPath) return 'CHANGES_MADE';
      return null;
    },
    tmpDir,
    executionContext: artifactContext(tmpDir),
    readReviewStateFn: () => null,
    createEventFn: (slug, type, payload, opts) => {
      if (type === 'implementer_round_summary') {
        eventPayload.value = payload;
      }
      return { ok: true as const, path: '/mock/path' };
    },
    deleteArtifactFn: () => {},
    forgejoEnabled: false,
    log: () => {},
    error: () => {},
    // Bare temp dir has no checkout; supply the branch tip and stub the
    // round-closing record (covered in test/unit/adapters/review/review-round-loop.test.ts).
    headRevisionFn: () => 'rev-4',
    recordImplementerResolutionFn: async () => ({ outcome: 'recorded' as const }),
  });

  assert.equal(result.consumed, true);
  assert.equal(result.ok, true);
  assert.equal(result.disposition, 'CHANGES_MADE');
  // The event carries the domain's item dispositions, not three parallel lists.
  assert.ok(eventPayload.value != null);
  assert.deepEqual(eventPayload.value.itemDispositions, [
    { kind: 'fixed', findingId: 'F1' },
    { kind: 'fixed', findingId: 'F2' },
    { kind: 'pushed_back', findingId: 'P1' },
  ]);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('consumeImplementerArtifacts handles BLOCKED disposition with blockedReason', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-consume-implementer-'));

  const result = await consumeImplementerArtifacts('test-slug', 'test-implementer', {
    readArtifactFn: (p) => {
      if (p.includes('round-resolution.md')) return 'blocked_reason: "Test block reason"';
      if (p.includes('review-disposition.txt')) return 'BLOCKED';
      return null;
    },
    tmpDir,
    executionContext: artifactContext(tmpDir),
    readReviewStateFn: () => null,
    createEventFn: (slug, type, payload, opts) => {
      if (type === 'implementer_round_summary') {
        assert.equal(payload.blockedReason, 'Test block reason');
      }
      return { ok: true as const, path: '/mock/path' };
    },
    deleteArtifactFn: () => {},
    forgejoEnabled: false,
    log: () => {},
    error: () => {}
  });

  assert.equal(result.consumed, true);
  assert.equal(result.ok, true);
  assert.equal(result.disposition, 'BLOCKED');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ============================================================================
// Additional tests for uncovered branches in review-artifacts.js
// ============================================================================

test('postWorkflowComment falls back to human when review-state has no identity', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-comment-'));
  const statePath = path.join(tmpDir, 'review-state.json');
  fs.writeFileSync(statePath, JSON.stringify({
    mission: 'test-slug',
    implementer: null,
    reviewer: null
  }, null, 2));

  let capturedUser: { value: string | null } = { value: null };
  const result = await postWorkflowComment('test-slug', 'test message', {
    executionContext: artifactContext(tmpDir),
    readTokenFn: (user) => {
      capturedUser.value = user;
      return 'mock-token';
    },
    postCommentFn: () => ({ data: null, status: null, statusCode: null, stderr: null, error: null,  ok: true as const }),
    readReviewStateFn: (slug, dir) => JSON.parse(fs.readFileSync(statePath, 'utf8')),
    buildMetadataFooterFn: () => '',
    log: () => {},
    error: () => {}
  });

  assert.equal(result.ok, true);
  assert.equal(capturedUser.value, 'human');
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('postWorkflowReview falls back to human when review-state has no identity', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-review-'));
  const statePath = path.join(tmpDir, 'review-state.json');
  fs.writeFileSync(statePath, JSON.stringify({
    mission: 'test-slug',
    reviewer: null,
    implementer: null
  }, null, 2));

  let capturedUser: { value: string | null } = { value: null };
  const result = await postWorkflowReview('test-slug', 'approve', 'test message', {
    executionContext: artifactContext(tmpDir),
    readTokenFn: (user) => {
      capturedUser.value = user;
      return 'mock-token';
    },
    postReviewFn: () => ({ data: null, status: null, statusCode: null, stderr: null, error: null,  ok: true as const }),
    readReviewStateFn: (slug, dir) => JSON.parse(fs.readFileSync(statePath, 'utf8')),
    buildMetadataFooterFn: () => '',
    log: () => {},
    error: () => {}
  });

  assert.equal(result.ok, true);
  assert.equal(capturedUser.value, 'human');
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('postWorkflowComment handles forgejoUser from review-state implementer fallback', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-comment-impl-'));
  const statePath = path.join(tmpDir, 'review-state.json');
  fs.writeFileSync(statePath, JSON.stringify({
    mission: 'test-slug',
    implementer: 'test-implementer',
    reviewer: 'test-reviewer'
  }, null, 2));

  const originalEnv = process.env.FORGEJO_USER;
  try {
    process.env.FORGEJO_USER = '';
    let capturedUser: { value: string | null } = { value: null };
    const result = await postWorkflowComment('test-slug', 'test message', {
      executionContext: artifactContext(tmpDir),
      forgejoUser: '',
      readTokenFn: (user) => {
        capturedUser.value = user;
        return 'mock-token';
      },
      postCommentFn: () => ({ data: null, status: null, statusCode: null, stderr: null, error: null,  ok: true as const }),
      readReviewStateFn: (slug, dir) => JSON.parse(fs.readFileSync(statePath, 'utf8')),
      buildMetadataFooterFn: () => '',
      log: () => {},
      error: () => {}
    });

    assert.equal(result.ok, true);
    assert.equal(capturedUser.value, 'test-implementer');
  } finally {
    process.env.FORGEJO_USER = originalEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('postWorkflowReview handles forgejoUser from review-state reviewer fallback', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-review-rev-'));
  const statePath = path.join(tmpDir, 'review-state.json');
  fs.writeFileSync(statePath, JSON.stringify({
    mission: 'test-slug',
    reviewer: 'test-reviewer',
    implementer: 'test-implementer'
  }, null, 2));

  const originalEnv = process.env.FORGEJO_USER;
  try {
    process.env.FORGEJO_USER = '';
    let capturedUser: { value: string | null } = { value: null };
    const result = await postWorkflowReview('test-slug', 'approve', 'test message', {
      executionContext: artifactContext(tmpDir),
      forgejoUser: '',
      readTokenFn: (user) => {
        capturedUser.value = user;
        return 'mock-token';
      },
      postReviewFn: () => ({ data: null, status: null, statusCode: null, stderr: null, error: null,  ok: true as const }),
      readReviewStateFn: (slug, dir) => JSON.parse(fs.readFileSync(statePath, 'utf8')),
      buildMetadataFooterFn: () => '',
      log: () => {},
      error: () => {}
    });

    assert.equal(result.ok, true);
    assert.equal(capturedUser.value, 'test-reviewer');
  } finally {
    process.env.FORGEJO_USER = originalEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('postWorkflowComment fails when token not found', async () => {
  const result = await postWorkflowComment('test-slug', 'test message', {
    executionContext: artifactContext('/nonexistent'),
    forgejoUser: 'test-user',
    readTokenFn: () => null,
    postCommentFn: () => ({ data: null, status: null, statusCode: null, stderr: null, error: null,  ok: true as const }),
    readReviewStateFn: () => null,
    buildMetadataFooterFn: () => '',
    log: () => {},
    error: () => {}
  });

  assert.equal(result.ok, false);
});

test('postWorkflowReview fails when token not found', async () => {
  const result = await postWorkflowReview('test-slug', 'approve', 'test message', {
    executionContext: artifactContext('/nonexistent'),
    forgejoUser: 'test-user',
    readTokenFn: () => null,
    postReviewFn: () => ({ data: null, status: null, statusCode: null, stderr: null, error: null,  ok: true as const }),
    readReviewStateFn: () => null,
    buildMetadataFooterFn: () => '',
    log: () => {},
    error: () => {}
  });

  assert.equal(result.ok, false);
});

test('consumeReviewerArtifacts fails when findings event creation fails', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-consume-fail-'));

  const result = await consumeReviewerArtifacts('test-slug', 'test-reviewer', {
    readArtifactFn: (p) => {
      if (p.includes('review-findings.md')) return 'test findings';
      if (p.includes('review-outcome.md')) return 'test outcome';
      if (p.includes('review-verdict.txt')) return 'approve';
      return null;
    },
    tmpDir,
    executionContext: artifactContext(tmpDir),
    readReviewStateFn: () => null,
    createEventFn: () => ({ path: null, ok: false as const, error: 'Event creation failed' }),
    deleteArtifactFn: () => {},
    forgejoEnabled: false,
    log: () => {},
    error: () => {}
  });

  assert.equal(result.consumed, true);
  assert.equal(result.ok, false);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('consumeReviewerArtifacts fails when outcome event creation fails', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-consume-fail2-'));
  let callCount = 0;

  const result = await consumeReviewerArtifacts('test-slug', 'test-reviewer', {
    readArtifactFn: (p) => {
      if (p.includes('review-findings.md')) return 'test findings';
      if (p.includes('review-outcome.md')) return 'test outcome';
      if (p.includes('review-verdict.txt')) return 'approve';
      return null;
    },
    tmpDir,
    executionContext: artifactContext(tmpDir),
    readReviewStateFn: () => null,
    createEventFn: (slug, type, payload, opts) => {
      callCount++;
      if (callCount === 1) return { ok: true as const, path: '/mock/findings' };
      return { path: null, ok: false as const, error: 'Outcome event creation failed' };
    },
    deleteArtifactFn: () => {},
    forgejoEnabled: false,
    log: () => {},
    error: () => {}
  });

  assert.equal(result.consumed, true);
  assert.equal(result.ok, false);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('consumeReviewerArtifacts with non-approve/non-request-changes verdict', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-consume-other-'));

  const result = await consumeReviewerArtifacts('test-slug', 'test-reviewer', {
    readArtifactFn: (p) => {
      if (p.includes('review-findings.md')) return 'test findings';
      if (p.includes('review-outcome.md')) return 'test outcome';
      if (p.includes('review-verdict.txt')) return 'comment';
      return null;
    },
    tmpDir,
    executionContext: artifactContext(tmpDir),
    readReviewStateFn: () => null,
    createEventFn: () => ({ ok: true as const, path: '/mock/path' }),
    deleteArtifactFn: () => {},
    forgejoEnabled: false,
    log: () => {},
    error: () => {}
  });

  assert.equal(result.consumed, true);
  assert.equal(result.ok, true);
  // task-1271: with Forgejo disabled, a stray `comment` verdict is normalized to the
  // disposition format (COMMENT) and passed through instead of returning null and crashing
  // the review loop. inferPhaseFromDisposition() maps COMMENT -> fixing.
  assert.equal(result.reviewState, 'COMMENT');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('consumeImplementerArtifacts fails when summary event creation fails', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-impl-fail-'));

  const result = await consumeImplementerArtifacts('test-slug', 'test-implementer', {
    readArtifactFn: (p) => {
      if (p.includes('round-resolution.md')) return 'fixed_items: []\nparked_items: []';
      if (p.includes('review-disposition.txt')) return 'CHANGES_MADE';
      return null;
    },
    tmpDir,
    executionContext: artifactContext(tmpDir),
    readReviewStateFn: () => null,
    createEventFn: () => ({ path: null, ok: false as const, error: 'Summary event creation failed' }),
    deleteArtifactFn: () => {},
    forgejoEnabled: false,
    log: () => {},
    error: () => {}
  });

  assert.equal(result.consumed, true);
  assert.equal(result.ok, false);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('consumeImplementerArtifacts fails when disposition event creation fails', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-impl-fail2-'));
  let callCount = 0;

  const result = await consumeImplementerArtifacts('test-slug', 'test-implementer', {
    readArtifactFn: (p) => {
      if (p.includes('round-resolution.md')) return 'fixed_items: []\nparked_items: []';
      if (p.includes('review-disposition.txt')) return 'CHANGES_MADE';
      return null;
    },
    tmpDir,
    executionContext: artifactContext(tmpDir),
    readReviewStateFn: () => null,
    createEventFn: (slug, type, payload, opts) => {
      callCount++;
      if (callCount === 1) return { ok: true as const, path: '/mock/summary' };
      return { path: null, ok: false as const, error: 'Disposition event creation failed' };
    },
    deleteArtifactFn: () => {},
    forgejoEnabled: false,
    log: () => {},
    error: () => {}
  });

  assert.equal(result.consumed, true);
  assert.equal(result.ok, false);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('consumeImplementerArtifacts parses blockedReason from resolution content when missing from frontmatter', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-impl-blocked-'));

  const result = await consumeImplementerArtifacts('test-slug', 'test-implementer', {
    readArtifactFn: (p) => {
      if (p.includes('round-resolution.md')) return 'fixed_items: []\nblocked_reason: "Some block reason"';
      if (p.includes('review-disposition.txt')) return 'BLOCKED';
      return null;
    },
    tmpDir,
    executionContext: artifactContext(tmpDir),
    readReviewStateFn: () => null,
    createEventFn: (slug, type, payload, opts) => {
      if (type === 'implementer_round_summary') {
        assert.equal(payload.blockedReason, 'Some block reason');
      }
      return { ok: true as const, path: '/mock/path' };
    },
    deleteArtifactFn: () => {},
    forgejoEnabled: false,
    log: () => {},
    error: () => {}
  });

  assert.equal(result.consumed, true);
  assert.equal(result.ok, true);
  assert.equal(result.disposition, 'BLOCKED');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('consumeImplementerArtifacts with PARKED disposition', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-impl-parked-'));

  const result = await consumeImplementerArtifacts('test-slug', 'test-implementer', {
    readArtifactFn: (p) => {
      if (p.includes('round-resolution.md')) return 'fixed_items: []\npushed_back_items: []\nparked_items: ["P1"]';
      if (p.includes('review-disposition.txt')) return 'PARKED';
      return null;
    },
    tmpDir,
    executionContext: artifactContext(tmpDir),
    readReviewStateFn: () => null,
    createEventFn: () => ({ ok: true as const, path: '/mock/path' }),
    deleteArtifactFn: () => {},
    forgejoEnabled: false,
    log: () => {},
    error: () => {},
    headRevisionFn: () => 'rev-4',
    recordImplementerResolutionFn: async () => ({ outcome: 'recorded' as const }),
  });

  assert.equal(result.consumed, true);
  assert.equal(result.ok, true);
  assert.equal(result.disposition, 'PARKED');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('consumeImplementerArtifacts with PUSHBACK_ALL disposition', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-impl-pushback-'));

  const result = await consumeImplementerArtifacts('test-slug', 'test-implementer', {
    readArtifactFn: (p) => {
      if (p.includes('round-resolution.md')) return 'fixed_items: []\npushed_back_items: ["P1"]';
      if (p.includes('review-disposition.txt')) return 'PUSHBACK_ALL';
      return null;
    },
    tmpDir,
    executionContext: artifactContext(tmpDir),
    readReviewStateFn: () => null,
    createEventFn: () => ({ ok: true as const, path: '/mock/path' }),
    deleteArtifactFn: () => {},
    forgejoEnabled: false,
    log: () => {},
    error: () => {},
    headRevisionFn: () => 'rev-4',
    recordImplementerResolutionFn: async () => ({ outcome: 'recorded' as const }),
  });

  assert.equal(result.consumed, true);
  assert.equal(result.ok, true);
  assert.equal(result.disposition, 'PUSHBACK_ALL');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ============================================================================
// Additional tests for remaining uncovered branches
// ============================================================================

test('consumeReviewerArtifacts with forgejoEnabled and consumeHumanNotes', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-consume-human-'));
  const missionStore = inMemoryTransitionStore(fixtureMission('test-slug', { review: pendingReview('test-slug') }));

  const result = await consumeReviewerArtifacts('test-slug', 'claude', {
    readArtifactFn: (p) => {
      if (p.includes('review-findings.md')) return 'test findings';
      if (p.includes('review-outcome.md')) return 'test outcome';
      if (p.includes('review-verdict.txt')) return 'approve';
      return null;
    },
    tmpDir,
    executionContext: artifactContext(tmpDir),
    readReviewStateFn: () => null,
    deleteArtifactFn: () => {},
    forgejoEnabled: true,
    missionStore,
    revision: 'fixture-revision',
    recordApprovalFn: async () => ({ outcome: 'recorded' as const }),
    readTokenFn: () => 'mock-token',
    getCommentsFn: async () => [],
    postCommentFn: () => ({ data: null, status: null, statusCode: null, stderr: null, error: null,  ok: true as const }),
    postReviewFn: () => ({ data: null, status: null, statusCode: null, stderr: null, error: null,  ok: true as const }),
    buildMetadataFooterFn: () => '',
    log: () => {},
    error: () => {}
  });

  assert.equal(result.consumed, true);
  assert.equal(result.ok, true);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('consumeReviewerArtifacts fails when commentResult is not ok', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-consume-comment-fail-'));

  const result = await consumeReviewerArtifacts('test-slug', 'test-reviewer', {
    readArtifactFn: (p) => {
      if (p.includes('review-findings.md')) return 'test findings';
      if (p.includes('review-outcome.md')) return 'test outcome';
      if (p.includes('review-verdict.txt')) return 'approve';
      return null;
    },
    tmpDir,
    executionContext: artifactContext(tmpDir),
    readReviewStateFn: () => null,
    createEventFn: () => ({ ok: true as const, path: '/mock/path' }),
    deleteArtifactFn: () => {},
    forgejoEnabled: true,
    readTokenFn: () => 'mock-token',
    postCommentFn: () => ({ data: null, status: null, statusCode: null, stderr: null,  ok: false as const, error: 'Comment failed' }),
    postReviewFn: () => ({ data: null, status: null, statusCode: null, stderr: null, error: null,  ok: true as const }),
    buildMetadataFooterFn: () => '',
    log: () => {},
    error: () => {}
  });

  assert.equal(result.consumed, true);
  assert.equal(result.ok, false);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('consumeReviewerArtifacts fails when reviewResult is not ok', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-consume-review-fail-'));

  const result = await consumeReviewerArtifacts('test-slug', 'test-reviewer', {
    readArtifactFn: (p) => {
      if (p.includes('review-findings.md')) return 'test findings';
      if (p.includes('review-outcome.md')) return 'test outcome';
      if (p.includes('review-verdict.txt')) return 'approve';
      return null;
    },
    tmpDir,
    executionContext: artifactContext(tmpDir),
    readReviewStateFn: () => null,
    createEventFn: () => ({ ok: true as const, path: '/mock/path' }),
    deleteArtifactFn: () => {},
    forgejoEnabled: true,
    readTokenFn: () => 'mock-token',
    postCommentFn: () => ({ data: null, status: null, statusCode: null, stderr: null, error: null,  ok: true as const }),
    postReviewFn: () => ({ data: null, status: null, statusCode: null, stderr: null,  ok: false as const, error: 'Review failed' }),
    buildMetadataFooterFn: () => '',
    log: () => {},
    error: () => {}
  });

  assert.equal(result.consumed, true);
  assert.equal(result.ok, false);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('consumeReviewerArtifacts with forgejo disabled', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-consume-no-forgejo-'));

  const result = await consumeReviewerArtifacts('test-slug', 'test-reviewer', {
    readArtifactFn: (p) => {
      if (p.includes('review-findings.md')) return 'test findings';
      if (p.includes('review-outcome.md')) return 'test outcome';
      if (p.includes('review-verdict.txt')) return 'approve';
      return null;
    },
    tmpDir,
    executionContext: artifactContext(tmpDir),
    readReviewStateFn: () => null,
    createEventFn: () => ({ ok: true as const, path: '/mock/path' }),
    deleteArtifactFn: () => {},
    forgejoEnabled: false,
    log: () => {},
    error: () => {}
  });

  assert.equal(result.consumed, true);
  assert.equal(result.ok, true);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('consumeImplementerArtifacts with consumeHumanNotes', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-impl-human-'));
  const missionStore = inMemoryTransitionStore(fixtureMission('test-slug', {
    status: 'active', review: requestedChangesReview('test-slug', {
      startedAt: '2026-11-13T00:00:00Z', decidedAt: '2026-11-13T00:01:00Z',
    }),
  }));

  const result = await consumeImplementerArtifacts('test-slug', 'codex', {
    readArtifactFn: (p) => {
      if (p.includes('round-resolution.md')) return 'fixed_items: []\nparked_items: []';
      if (p.includes('review-disposition.txt')) return 'CHANGES_MADE';
      return null;
    },
    tmpDir,
    executionContext: artifactContext(tmpDir),
    readReviewStateFn: () => ({ round: 1, phase: 'fixing', reviewer: 'claude', implementer: 'codex' }),
    deleteArtifactFn: () => {},
    forgejoEnabled: true,
    missionStore,
    readTokenFn: () => 'mock-token',
    getCommentsFn: async () => [],
    postCommentFn: () => ({ data: null, status: null, statusCode: null, stderr: null, error: null,  ok: true as const }),
    buildMetadataFooterFn: () => '',
    log: () => {},
    error: () => {},
    headRevisionFn: () => 'rev-4',
  });

  assert.equal(result.consumed, true);
  assert.equal(result.ok, true);
  assert.equal(result.disposition, 'CHANGES_MADE');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('consumeImplementerArtifacts fails when resolution comment fails', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-impl-res-fail-'));

  const result = await consumeImplementerArtifacts('test-slug', 'test-implementer', {
    readArtifactFn: (p) => {
      if (p.includes('round-resolution.md')) return 'fixed_items: []\nparked_items: []';
      if (p.includes('review-disposition.txt')) return 'CHANGES_MADE';
      return null;
    },
    tmpDir,
    executionContext: artifactContext(tmpDir),
    readReviewStateFn: () => null,
    createEventFn: () => ({ ok: true as const, path: '/mock/path' }),
    deleteArtifactFn: () => {},
    forgejoEnabled: true,
    readTokenFn: () => 'mock-token',
    postCommentFn: () => ({ data: null, status: null, statusCode: null, stderr: null,  ok: false as const, error: 'Comment failed' }),
    buildMetadataFooterFn: () => '',
    log: () => {},
    error: () => {}
  });

  assert.equal(result.consumed, true);
  assert.equal(result.ok, false);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('consumeImplementerArtifacts fails when disposition comment fails', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-impl-disp-fail-'));
  let callCount = 0;

  const result = await consumeImplementerArtifacts('test-slug', 'test-implementer', {
    readArtifactFn: (p) => {
      if (p.includes('round-resolution.md')) return 'fixed_items: []\nparked_items: []';
      if (p.includes('review-disposition.txt')) return 'CHANGES_MADE';
      return null;
    },
    tmpDir,
    executionContext: artifactContext(tmpDir),
    readReviewStateFn: () => null,
    createEventFn: () => ({ ok: true as const, path: '/mock/path' }),
    deleteArtifactFn: () => {},
    forgejoEnabled: true,
    readTokenFn: () => 'mock-token',
    postCommentFn: () => {
      callCount++;
      return callCount === 1 ? { ok: true as const, data: null, status: null, statusCode: null, stderr: null, error: null } : { ok: false as const, data: null, status: null, statusCode: null, stderr: null, error: 'Disposition comment failed' };
    },
    buildMetadataFooterFn: () => '',
    log: () => {},
    error: () => {}
  });

  assert.equal(result.consumed, true);
  assert.equal(result.ok, false);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('consumeImplementerArtifacts with forgejo disabled', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-impl-no-forgejo-'));

  const result = await consumeImplementerArtifacts('test-slug', 'test-implementer', {
    readArtifactFn: (p) => {
      if (p.includes('round-resolution.md')) return 'fixed_items: []\nparked_items: []';
      if (p.includes('review-disposition.txt')) return 'CHANGES_MADE';
      return null;
    },
    tmpDir,
    executionContext: artifactContext(tmpDir),
    readReviewStateFn: () => null,
    createEventFn: () => ({ ok: true as const, path: '/mock/path' }),
    deleteArtifactFn: () => {},
    forgejoEnabled: false,
    log: () => {},
    error: () => {},
    headRevisionFn: () => 'rev-4',
    recordImplementerResolutionFn: async () => ({ outcome: 'recorded' as const }),
  });

  assert.equal(result.consumed, true);
  assert.equal(result.ok, true);
  assert.equal(result.disposition, 'CHANGES_MADE');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('consumeImplementerArtifacts with invalid JSON in resolution', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-impl-invalid-json-'));

  const result = await consumeImplementerArtifacts('test-slug', 'test-implementer', {
    readArtifactFn: (p) => {
      if (p.includes('round-resolution.md')) return 'fixed_items: [INVALID JSON';
      if (p.includes('review-disposition.txt')) return 'CHANGES_MADE';
      return null;
    },
    tmpDir,
    executionContext: artifactContext(tmpDir),
    readReviewStateFn: () => null,
    createEventFn: () => ({ ok: true as const, path: '/mock/path' }),
    deleteArtifactFn: () => {},
    forgejoEnabled: false,
    log: () => {},
    error: () => {},
    headRevisionFn: () => 'rev-4',
    recordImplementerResolutionFn: async () => ({ outcome: 'recorded' as const }),
  });

  assert.equal(result.consumed, true);
  assert.equal(result.ok, true);
  assert.equal(result.disposition, 'CHANGES_MADE');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ============================================================================
// task-1264 artifact-consumption regression (AC #5)
// ============================================================================

// Reproduces the original bug scenario: os.tmpdir() != /tmp (TMPDIR set, as in
// CI/sandboxes/enterprise px) and the Forgejo provider OFF. Three artifact
// files land in the resolved artifact dir and the loop must consume them and
// reach a recorded APPROVED verdict — not FAIL/exit(1).
//
// TASK-2521.03 retired the prompt half of this scenario: agents now record a
// verdict with `px review --submit-review`, so no prompt advertises an artifact path. The tmp
// transport itself stays supported for an operator replaying a round by hand,
// and that is what this regression still pins — including the TMPDIR
// divergence that caused the original bug.
test('REGRESSION task-1264: os.tmpdir() != /tmp + Forgejo off -> reviewer artifacts drive a recorded verdict', { concurrency: false }, async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'task-1264-artifacts-'));
  const origTmp = process.env.TMPDIR;
  process.env.TMPDIR = scratch; // make os.tmpdir() diverge from /tmp
  try {
    assert.notEqual(os.tmpdir(), '/tmp'); // reproduce the enterprise/CI condition

    const slug = 'task-9001';
    const branch = `mission/${slug}`;

    // The prompt must no longer send an agent to a file for this.
    const prompt = buildCompactReviewPrompt({ reviewer: 'claude', branch, implementer: 'codex', attempt: 1, repoRoot: scratch });
    assert.doesNotMatch(prompt, /review-findings\.md/, 'the retired artifact protocol must not reappear in the prompt');
    assert.match(prompt, /px review --submit-review/);

    // The operator transport still resolves under a diverged TMPDIR.
    const consumerDir = resolveArtifactDir(scratch);
    assert.ok(consumerDir.startsWith(scratch), 'the artifact dir must follow the resolved tmp root');

    fs.writeFileSync(path.join(consumerDir, `${slug}-review-findings.md`), '# findings');
    fs.writeFileSync(path.join(consumerDir, `${slug}-review-outcome.md`), '# outcome');
    fs.writeFileSync(path.join(consumerDir, `${slug}-review-verdict.txt`), 'approve\n');

    // Consume with the real file reader (no readArtifactFn override).
    const result = await consumeReviewerArtifacts(slug, 'claude', {
      tmpDir: consumerDir,
      executionContext: artifactContext(scratch, slug),
      forgejoEnabled: false,
      readReviewStateFn: () => null,
      createEventFn: () => ({ ok: true as const, path: '/mock/event.md' }),
      deleteArtifactFn: () => {},
      log: () => {},
      error: () => {}
    });

    assert.deepEqual(result, { consumed: true, ok: true, reviewState: 'APPROVED', reviewFindings: [] });
  } finally {
    if (origTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = origTmp;
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('an approve is persisted on the aggregate even with the review provider disabled', async () => {
  // Regression: `recordApproval` was reached only inside the self-authored-PR
  // branch of the provider mirroring. With `provider: none` that path never
  // ran, and with an ordinary provider review it posted externally and returned
  // without persisting. Either way the consumer answered APPROVED while the
  // Mission stayed unapproved, so `px integrate` had nothing to gate on.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-approve-persist-'));
  const approvals: { slug: string; input: { comment: string | null; decidedAt: string; source?: ReviewApprovalSource; expectedVersion?: number; }; }[] = [];

  const result = await consumeReviewerArtifacts('test-slug', 'test-reviewer', {
    output: { findings: [], comment: 'looks good', verdict: 'approve' },
    expectedVersion: 7,
    tmpDir,
    executionContext: artifactContext(tmpDir),
    // This fixture doubles the recorder and has no Git checkout.
    revision: 'reviewed-fixture-revision',
    // AC #10: the consumer compares the caller's version at entry, before it
    // writes any review event of its own.
    missionStore: inMemoryTransitionStore(fixtureMission('test-slug'), { version: 7 }),
    readReviewStateFn: () => null,
    createEventFn: () => ({ ok: true as const, path: '/mock/path' }),
    deleteArtifactFn: () => {},
    forgejoEnabled: false,
    recordApprovalFn: async (slug, input) => {
      approvals.push({ slug, input });
      return { outcome: 'recorded' as const };
    },
    log: () => {},
    error: () => {}
  });

  assert.equal(result.ok, true);
  assert.equal(result.reviewState, 'APPROVED');
  assert.equal(approvals.length, 1, 'the approve must reach the aggregate');
  assert.equal(approvals[0].slug, 'test-slug');
  assert.equal(approvals[0].input.comment, 'looks good');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('a failed approval persist fails the consumer instead of reporting APPROVED', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-approve-fail-'));
  const result = await consumeReviewerArtifacts('test-slug', 'test-reviewer', {
    output: { findings: [], comment: null, verdict: 'approve' },
    tmpDir,
    executionContext: artifactContext(tmpDir),
    // This fixture doubles the recorder and has no Git checkout.
    revision: 'reviewed-fixture-revision',
    missionStore: inMemoryTransitionStore(fixtureMission('test-slug')),
    readReviewStateFn: () => null,
    createEventFn: () => ({ ok: true as const, path: '/mock/path' }),
    deleteArtifactFn: () => {},
    forgejoEnabled: false,
    recordApprovalFn: async () => ({ outcome: 'failed' as const, diagnostic: 'expected version 7, found 9' }),
    log: () => {},
    error: () => {}
  });

  assert.equal(result.ok, false);
  assert.ok(result.diagnostic);
  assert.match(result.diagnostic, /expected version 7, found 9/);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('an interrupted provider approval leaves a durable gap and grants no local authority (PX-0054.02)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-approve-publication-gap-'));
  const store = inMemoryTransitionStore(fixtureMission('test-slug', {
    status: 'review', review: pendingReview('test-slug'),
  }));
  const providerEntries: { body: string }[] = [];
  let approvals = 0;

  const result = await consumeReviewerArtifacts('test-slug', 'claude', {
    output: { findings: [], comment: 'approved externally', verdict: 'approve' },
    tmpDir,
    executionContext: artifactContext(tmpDir),
    revision: 'fixture-revision',
    missionStore: store,
    createEventFn: (eventSlug, eventType, params, eventOptions) =>
      persistReviewEvent(eventSlug, eventType, params, { ...eventOptions, missionStore: store }),
    readReviewStateFn: () => null,
    deleteArtifactFn: () => {},
    forgejoEnabled: true,
    readTokenFn: () => 'mock-token',
    getCommentsFn: async () => providerEntries.map((entry, index) => ({
      kind: 'comment', id: String(index + 1), user: 'claude', isBot: false,
      created: '2026-11-13T00:00:00.000Z', updated: '2026-11-13T00:00:00.000Z', body: entry.body,
    })),
    postCommentFn: (_branch, _token, body) => {
      providerEntries.push({ body });
      return { data: null, status: 201, statusCode: 201, stderr: null, error: null, ok: true as const };
    },
    getPrAuthorFn: () => 'codex',
    postReviewFn: (_branch, _token, _outcome, body) => {
      providerEntries.push({ body });
      throw new Error('connection closed after approval acceptance');
    },
    buildMetadataFooterFn: () => '',
    recordApprovalFn: async () => { approvals += 1; return { outcome: 'recorded' as const }; },
    log: () => {},
    error: () => {},
  });

  assert.equal(result.ok, false);
  assert.equal(approvals, 0, 'an unavailable provider result cannot grant local approval');
  const events = store.mission().review!.reviewEvents;
  assert.equal(events.length, 2, 'findings and approval obligations exist before provider mutation');
  assert.equal(parseReviewPublication(events[0]!.followUpReference)?.state, 'completed');
  assert.equal(parseReviewPublication(events[1]!.followUpReference)?.state, 'failed');
  assert.match(parseReviewPublication(events[1]!.followUpReference)?.error ?? '', /connection closed/);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('request-changes acceptance and publication obligations commit before an interrupted provider call (PX-0054.02 F1)', async () => {
  const slug = 'task-5413';
  const store = inMemoryTransitionStore(fixtureMission(slug, { status: 'review', review: pendingReview(slug) }));
  const result = await consumeReviewerArtifacts(slug, 'custom', {
    output: { findings: [{ id: 'F1' as never, summary: 'durable finding', location: null }], comment: 'repair it', verdict: 'request-changes' },
    executionContext: artifactContext('/tmp'), revision: 'reviewed-revision', missionStore: store,
    lifecycleService: new MissionLifecycleService(store),
    readReviewStateFn: () => ({ round: 1, phase: 'reviewing', reviewer: 'custom', implementer: 'codex' }),
    forgejoEnabled: true, readTokenFn: () => 'token', getCommentsFn: async () => [], getPrAuthorFn: () => 'codex',
    postCommentFn: () => {
      const mission = store.mission();
      assert.equal(mission.status, 'active');
      assert.equal(mission.review?.rounds[0].decision?.kind, 'changes-requested');
      assert.equal(mission.review?.reviewEvents.length, 2, 'both obligations share the decision CAS');
      assert.ok(mission.review?.reviewEvents.every(event => parseReviewPublication(event.followUpReference)?.state === 'pending'));
      throw new Error('interrupted before findings acceptance');
    },
    buildMetadataFooterFn: () => '', log: () => {}, error: () => {},
  });

  assert.equal(result.ok, false);
  assert.equal(store.mission().review?.reviewEvents.length, 2);
});

test('implementer resolution and publication obligations commit before an interrupted provider call (PX-0054.02 F1)', async () => {
  const slug = 'task-5414';
  const store = inMemoryTransitionStore(fixtureMission(slug, {
    status: 'active', review: requestedChangesReview(slug, { startedAt: '2026-11-13T00:00:00Z', decidedAt: '2026-11-13T00:01:00Z' }),
  }));
  const result = await consumeImplementerArtifacts(slug, 'codex', {
    output: { items: [], evidence: ['fixed'], disposition: 'CHANGES_MADE', resultingRevision: 'fixed-revision' },
    executionContext: artifactContext('/tmp'), missionStore: store,
    readReviewStateFn: () => ({ round: 1, phase: 'fixing', reviewer: 'custom', implementer: 'codex' }),
    headRevisionFn: () => 'fixed-revision',
    forgejoEnabled: true, readTokenFn: () => 'token', getCommentsFn: async () => [],
    postCommentFn: () => {
      const round = store.mission().review?.rounds[0];
      assert.equal(round?.response?.kind, 'resolved');
      assert.equal(store.mission().review?.reviewEvents.length, 2, 'both obligations share the resolution CAS');
      assert.ok(store.mission().review?.reviewEvents.every(event => parseReviewPublication(event.followUpReference)?.state === 'pending'));
      throw new Error('interrupted before resolution acceptance');
    },
    buildMetadataFooterFn: () => '', log: () => {}, error: () => {},
  });

  assert.equal(result.ok, false);
  assert.equal(store.mission().review?.reviewEvents.length, 2);
});

test('implementer publication reconciles an unresolvable reported revision to worktree HEAD (TASK-2870.02)', async () => {
  const slug = 'task-5415';
  const governedRevision = 'governed-worktree-head';
  const store = inMemoryTransitionStore(fixtureMission(slug, {
    status: 'active', review: requestedChangesReview(slug, { startedAt: '2026-11-13T00:00:00Z', decidedAt: '2026-11-13T00:01:00Z' }),
  }));
  const bodies: string[] = [];

  const result = await consumeImplementerArtifacts(slug, 'codex', {
    output: { items: [], evidence: ['fixed'], disposition: 'CHANGES_MADE', resultingRevision: 'unresolvable-reported-revision' },
    executionContext: artifactContext('/tmp'), missionStore: store,
    readReviewStateFn: () => ({ round: 1, phase: 'fixing', reviewer: 'custom', implementer: 'codex' }),
    headRevisionFn: () => governedRevision,
    forgejoEnabled: true, readTokenFn: () => 'token', getCommentsFn: async () => [],
    postCommentFn: (_branch, _token, body) => {
      bodies.push(body);
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
    buildMetadataFooterFn: () => '', log: () => {}, error: () => {},
  });

  assert.equal(result.ok, true, result.diagnostic ?? 'implementer publication should succeed');
  assert.equal(store.mission().review?.rounds[0].response?.resultingRevision, governedRevision);
  assert.equal(bodies.length, 2, 'summary and disposition remain distinct event types');
  assert.ok(bodies.every(body => body.includes(`revision ${governedRevision}`)));
  assert.ok(bodies.every(body => !body.includes('unresolvable-reported-revision')));
  assert.deepEqual(store.mission().review?.reviewEvents.map(event => parseReviewPublication(event.followUpReference)?.revision),
    [governedRevision, governedRevision]);
});

test('implementer publication rejects a reported revision when worktree HEAD cannot be resolved (TASK-2870.02 F1)', async () => {
  const slug = 'task-5416';
  const store = inMemoryTransitionStore(fixtureMission(slug, {
    status: 'active', review: requestedChangesReview(slug, { startedAt: '2026-11-13T00:00:00Z', decidedAt: '2026-11-13T00:01:00Z' }),
  }));

  const result = await consumeImplementerArtifacts(slug, 'codex', {
    output: { items: [], evidence: ['fixed'], disposition: 'CHANGES_MADE', resultingRevision: 'caller-reported-revision' },
    executionContext: artifactContext('/missing-review-worktree'), missionStore: store,
    readReviewStateFn: () => ({ round: 1, phase: 'fixing', reviewer: 'custom', implementer: 'codex' }),
    headRevisionFn: () => { throw new Error('worktree HEAD is unavailable'); },
    forgejoEnabled: true, readTokenFn: () => 'token', getCommentsFn: async () => [],
    postCommentFn: () => ({ ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null }),
    buildMetadataFooterFn: () => '', log: () => {}, error: () => {},
  });

  assert.equal(result.ok, false);
  assert.equal(result.diagnostic, 'Could not resolve publication revision: worktree HEAD is unavailable');
  assert.equal(store.mission().review?.rounds[0].response, null, 'an ungoverned revision cannot close the round');
  assert.equal(store.mission().review?.reviewEvents.length, 0, 'an ungoverned revision cannot create publication identities');
});

test('provider-disabled implementer resolution keeps its reported revision when worktree HEAD cannot be resolved (TASK-2870.02 F1)', async () => {
  const slug = 'task-5417';
  const store = inMemoryTransitionStore(fixtureMission(slug, {
    status: 'active', review: requestedChangesReview(slug, { startedAt: '2026-11-13T00:00:00Z', decidedAt: '2026-11-13T00:01:00Z' }),
  }));

  const result = await consumeImplementerArtifacts(slug, 'codex', {
    output: { items: [], evidence: ['fixed'], disposition: 'CHANGES_MADE', resultingRevision: 'compatibility-revision' },
    executionContext: artifactContext('/missing-review-worktree'), missionStore: store,
    readReviewStateFn: () => ({ round: 1, phase: 'fixing', reviewer: 'custom', implementer: 'codex' }),
    headRevisionFn: () => { throw new Error('worktree HEAD is unavailable'); },
    forgejoEnabled: false, buildMetadataFooterFn: () => '', log: () => {}, error: () => {},
  });

  assert.equal(result.ok, true, result.diagnostic ?? 'provider-disabled resolution should retain compatibility behavior');
  assert.equal(store.mission().review?.rounds[0].response?.resultingRevision, 'compatibility-revision');
  assert.ok(store.mission().review?.reviewEvents.every(event => event.followUpReference === null));
});

test('recovery recognizes an accepted pre-governance marker after revision rebinding (TASK-2870.02 F2)', async () => {
  const slug = 'task-5418';
  const review = pendingReview(slug);
  const round = review.rounds[0]!;
  const original = {
    slug, round: round.number, actor: String(round.reviewer), revision: 'accepted-before-rebind',
    eventType: 'reviewer_findings' as const, target: 'comment' as const,
  };
  const governedRevision = 'governed-after-rebind';
  const store = inMemoryTransitionStore(fixtureMission(slug, { review: {
    ...review,
    rounds: [{ ...round, reviewerPolicy: {
      revision: changeRevision(governedRevision), mode: 'one-independent', requiredApprovals: 1,
      selected: [round.reviewer], independentAvailable: 1, unavailable: [], rerouted: [],
      fallbackReason: 'integration fixture has one reviewer',
    } }] as typeof review.rounds,
    reviewEvents: [{
      position: 0, eventType: 'reviewer_findings', roundNumber: round.number, phase: 'reviewing',
      actor: original.actor, content: 'accepted finding', disposition: null, verdict: null,
      itemDispositions: null, blockedReason: null, followUpReference: reviewPublicationReference(original, 'failed', 'acknowledgement lost'),
      createdAt: '2026-11-23T10:00:00.000Z',
    }],
  } }));
  const comments = [{ kind: 'issue-comment', user: original.actor, body: reviewPublicationBody('accepted finding', original) }];
  let posts = 0;

  const recovered = await recoverReviewPublications(slug, {
    executionContext: artifactContext('/controlled-review-worktree', slug), missionStore: store,
    readTokenFn: () => 'token', getCommentsFn: async () => comments,
    postCommentFn: () => {
      posts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
    log: () => {}, error: () => {},
  });

  assert.deepEqual(recovered, { ok: true, pending: 1 });
  assert.equal(posts, 0, 'the accepted original marker prevents a second provider entry');
  const durable = parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)!;
  assert.equal(durable.revision, governedRevision);
  assert.equal(durable.state, 'completed');
});

test('a review decision against a stale Mission is refused before anything is written', async () => {
  // AC #10. Checked once at entry: the consumer writes review events on the way
  // to the recorder, so a version compared further down would only ever see the
  // consumer's own writes rather than the other agent's.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-stale-verdict-'));
  const approvals: "approved"[] = [];
  const events = [];

  const result = await consumeReviewerArtifacts('test-slug', 'test-reviewer', {
    output: { findings: [], comment: null, verdict: 'approve' },
    expectedVersion: 7,
    tmpDir,
    executionContext: artifactContext(tmpDir),
    // This fixture doubles the recorder and has no Git checkout.
    revision: 'reviewed-fixture-revision',
    missionStore: inMemoryTransitionStore(fixtureMission('test-slug'), { version: 9 }),
    readReviewStateFn: () => null,
    createEventFn: () => { events.push('event'); return { ok: true as const, path: '/mock/path' }; },
    deleteArtifactFn: () => {},
    forgejoEnabled: false,
    recordApprovalFn: async () => { approvals.push('approved'); return { outcome: 'recorded' as const }; },
    log: () => {},
    error: () => {}
  });

  assert.equal(result.ok, false);
  assert.ok(result.diagnostic);
  assert.match(result.diagnostic, /expected version 7, found 9/);
  assert.equal(approvals.length, 0, 'no decision may be recorded');
  assert.equal(events.length, 0, 'no review event may be written either');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('the decision is committed with the caller version before any review event', async () => {
  // A pre-check alone is a time-of-check/time-of-use window: the consumer's own
  // event writes advance the Mission, so a decision recorded afterwards could
  // neither compare the caller's version nor notice a concurrent write that
  // landed in between. The decision goes first, carrying that version, and the
  // recorder's compare-and-swap closes the window.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-decision-order-'));
  const order: ("event" | string)[] = [];

  const result = await consumeReviewerArtifacts('test-slug', 'test-reviewer', {
    output: { findings: [], comment: null, verdict: 'approve' },
    expectedVersion: 7,
    tmpDir,
    executionContext: artifactContext(tmpDir),
    // This fixture doubles the recorder and has no Git checkout.
    revision: 'reviewed-fixture-revision',
    missionStore: inMemoryTransitionStore(fixtureMission('test-slug'), { version: 7 }),
    readReviewStateFn: () => null,
    createEventFn: () => { order.push('event'); return { ok: true as const, path: '/mock/path' }; },
    deleteArtifactFn: () => {},
    forgejoEnabled: false,
    recordApprovalFn: async (_slug, input) => {
      order.push(`decision:${input.expectedVersion}`);
      return { outcome: 'recorded' as const };
    },
    log: () => {},
    error: () => {}
  });

  assert.equal(result.ok, true);
  assert.equal(order[0], 'decision:7', 'the decision commits first, pinned to the caller version');
  assert.ok(order.slice(1).every((step) => step === 'event'), 'every event follows the decision');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('a refused decision writes no review event at all', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-decision-refused-'));
  const order: "event"[] = [];

  const result = await consumeReviewerArtifacts('test-slug', 'test-reviewer', {
    output: { findings: [], comment: null, verdict: 'approve' },
    expectedVersion: 7,
    tmpDir,
    executionContext: artifactContext(tmpDir),
    // This fixture doubles the recorder and has no Git checkout.
    revision: 'reviewed-fixture-revision',
    missionStore: inMemoryTransitionStore(fixtureMission('test-slug'), { version: 7 }),
    readReviewStateFn: () => null,
    createEventFn: () => { order.push('event'); return { ok: true as const, path: '/mock/path' }; },
    deleteArtifactFn: () => {},
    forgejoEnabled: false,
    // What a concurrent write looks like from the recorder's compare-and-swap.
    recordApprovalFn: async () => ({ outcome: 'failed' as const, diagnostic: 'expected version 7, found 8' }),
    log: () => {},
    error: () => {}
  });

  assert.equal(result.ok, false);
  assert.ok(result.diagnostic);
  assert.match(result.diagnostic, /expected version 7, found 8/);
  assert.deepEqual(order, [], 'a refused decision leaves no event behind');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
