import { reviewVerdictFixture } from '../../helpers/review-verdict-fixture.js';
import { ReviewState } from '../../../src/adapters/review/review-state.js';
import { reviewStateWriterFixture } from '../../helpers/review-state-writer.js';
import { missionExecutionContext } from '../../fixtures/mission-execution-context.js';
// review identity.
// Related scenarios share imports; each contract keeps its own hooks and mutable fixtures.
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  readComments,
  commentRound,
  submitReviewRound,
  closeMissionPr,
  readTextFlag,
} from '../../../src/adapters/review/review-commands.js';
import { buildCompactReviewPrompt, buildCompactActOnReviewPrompt } from '../../../src/adapters/review/review-prompts.js';

// Regression provenance: TASK-2622.08.
describe("review identity", { concurrency: false }, () => {
  const TEST_SLUG = 'task-test-identity-fail';
  const executionContext = missionExecutionContext({ missionId: TEST_SLUG, missionWorktree: process.cwd() });

  function reviewStateStub(reviewer = 'claude', implementer = 'mistral') {
    return new ReviewState(TEST_SLUG, {
      reviewer,
      implementer,
      round: 1,
      phase: 'reviewing' as const,
      startedAt: '2026-05-25T19:35:13Z'
    });
  }

  async function captureExit(fn: () => unknown | Promise<unknown>) {
    const originalExit = process.exit;
    const originalError = console.error;
    const originalLog = console.log;
    const errors: string[] = [];
    let exitCode: { value: string | number | null | undefined | null } = { value: null };

    process.exit = (code) => {
      exitCode.value = code;
      throw new Error(`process.exit(${code})`);
    };
    console.error = (...args) => errors.push(args.join(' '));
    console.log = () => {};

    try {
      await fn();
    } catch (err) {
      if (!(err instanceof Error) || !err.message.startsWith('process.exit(')) throw err;
    } finally {
      process.exit = originalExit;
      console.error = originalError;
      console.log = originalLog;
    }

    return { exitCode: exitCode.value, errors };
  }

  test('readComments falls back to review-state identity when FORGEJO_USER is missing', async () => {
    const originalUser = process.env.FORGEJO_USER;
    delete process.env.FORGEJO_USER;

    try {
      const logs: string[] = [];
      const { exitCode, errors } = await captureExit(async () => {
        await readComments(TEST_SLUG, {
          readReviewStateFn: () => reviewStateStub('claude', 'mistral'),
          readTokenFn: () => 'token-123',
          getCommentsFn: async () => [],
          isForgejoReviewEnabledFn: () => true,
          log: (line) => logs.push(line)
        });
      });
      assert.equal(exitCode, null);
      assert.equal(errors.length, 0);
      assert.ok(logs.some(line => line.includes('Reading PR comments on mission/task-test-identity-fail as claude')));
    } finally {
      process.env.FORGEJO_USER = originalUser;
    }
  });

  test('commentRound falls back to review-state identity when FORGEJO_USER is missing', async () => {
    const originalUser = process.env.FORGEJO_USER;
    delete process.env.FORGEJO_USER;

    try {
      const writes: { slug: string; reviewer: unknown; }[] = [];
      const { exitCode, errors } = await captureExit(() => commentRound(TEST_SLUG, 'test message', {
        executionContext,
        readReviewStateFn: () => reviewStateStub('claude', 'mistral'),
        writeReviewStateFn: reviewStateWriterFixture(async (slug, state) => writes.push({ slug, reviewer: state.reviewer })),
        postCommentFn: () => ({ data: null, status: null, statusCode: null, stderr: null, error: null,  ok: true as const }),
        readTokenFn: () => 'token-123'
      }));
      assert.equal(exitCode, null);
      assert.equal(errors.length, 0);
      assert.equal(writes.length, 1);
      assert.equal(writes[0].reviewer, 'claude');
    } finally {
      process.env.FORGEJO_USER = originalUser;
    }
  });

  test('readTextFlag prefers file content for multiline markdown bodies', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-text-flag-'));
    const commentPath = path.join(tempDir, 'comment.md');
    fs.writeFileSync(commentPath, '## Header\n\n`code`\n', 'utf8');

    try {
      const value = readTextFlag(
        ['--comment-file', commentPath, '--comment', 'inline fallback'],
        '--comment',
        '--comment-file',
        'comment'
      );
      assert.equal(value, '## Header\n\n`code`');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('submitReviewRound falls back to review-state identity when FORGEJO_USER is missing', async () => {
    const originalUser = process.env.FORGEJO_USER;
    delete process.env.FORGEJO_USER;

    try {
      const authority = reviewVerdictFixture(TEST_SLUG, 'claude', 'mistral');
      const { exitCode, errors } = await captureExit(() => submitReviewRound(TEST_SLUG, 'approve', 'test summary', {
        executionContext,
        ...authority,
        getPrAuthorFn: () => 'different-author',
        postReviewFn: () => ({ data: null, status: null, statusCode: null, stderr: null, error: null,  ok: true as const }),
        readTokenFn: () => 'token-123',
        isForgejoReviewEnabledFn: () => true
      }));
      assert.equal(exitCode, null);
      assert.equal(errors.length, 0);
      assert.equal(authority.missionStore.mission().review!.rounds[0].decision?.kind, 'approved');
    } finally {
      process.env.FORGEJO_USER = originalUser;
    }
  });

  test('submitReviewRound ignores FORGEJO_USER and uses review-state identity', async () => {
    const originalUser = process.env.FORGEJO_USER;
    process.env.FORGEJO_USER = 'override-reviewer';

    try {
      let capturedUser: { value: string | null } = { value: null };
      const { exitCode, errors } = await captureExit(() => submitReviewRound(TEST_SLUG, 'approve', 'test summary', {
        executionContext,
        ...reviewVerdictFixture(TEST_SLUG, 'state-reviewer', 'state-implementer'),
        writeReviewStateFn: reviewStateWriterFixture(async () => {}),
        postReviewFn: () => ({ data: null, status: null, statusCode: null, stderr: null, error: null,  ok: true as const }),
        readTokenFn: (user) => {
          capturedUser.value = user;
          return 'token-123';
        },
        isForgejoReviewEnabledFn: () => true,
        getPrAuthorFn: () => 'different-author'
      }));
      assert.equal(exitCode, null);
      assert.equal(errors.length, 0);
      assert.equal(capturedUser.value, 'state-reviewer');
    } finally {
      if (originalUser === undefined) delete process.env.FORGEJO_USER;
      else process.env.FORGEJO_USER = originalUser;
    }
  });

  test('closeMissionPr falls back to review-state identity when FORGEJO_USER is missing', async () => {
    const originalUser = process.env.FORGEJO_USER;
    delete process.env.FORGEJO_USER;

    try {
      const logs: string[] = [];
      const { exitCode, errors } = await captureExit(() => closeMissionPr(TEST_SLUG, {
        executionContext,
        readReviewStateFn: () => reviewStateStub('claude', 'mistral'),
        readTokenFn: () => 'token-123',
        closePrFn: async () => ({ ok: true as const }),
        log: (line) => logs.push(line)
      }));
      assert.equal(exitCode, null);
      assert.equal(errors.length, 0);
      assert.ok(logs.some(line => line.includes('Closing PR')));
    } finally {
      process.env.FORGEJO_USER = originalUser;
    }
  });
});

// Regression provenance: TASK-2622.08.
describe("review identity placeholder", { concurrency: false }, () => {
  test('buildCompactReviewPrompt uses actualReviewer when provided', () => {
    const prompt = buildCompactReviewPrompt({
      reviewer: 'claude',
      branch: 'mission/task-1051',
      implementer: 'codex',
      attempt: 1,
      actualReviewer: 'vibe'
    });

    // TASK-2521.03 replaced the artifact protocol: the reviewer's one write is
    // `px review --submit-review`, and the context read is `px status`.
    assert.match(prompt, /Submit your final decision with `px review --submit-review`/);
    assert.match(prompt, /px status/);
    assert.doesNotMatch(prompt, /Reviewer: claude/);
    assert.doesNotMatch(prompt, /Reviewer: vibe/);
  });

  test('buildCompactActOnReviewPrompt uses actualImplementer when provided', () => {
    const prompt = buildCompactActOnReviewPrompt({
      implementer: 'custom',
      branch: 'mission/task-1051',
      attempt: 1,
      actualImplementer: 'codex'
    });

    assert.match(prompt, /You are the implementer agent family: `codex`/);
    assert.match(prompt, /px resolve --slug task-1051 --actor codex/);
    assert.ok(!prompt.includes('agent family: `custom`'), 'Should not contain the original implementer in identity spot');
  });
});
