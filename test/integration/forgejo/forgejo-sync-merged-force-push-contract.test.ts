type ForgejoOptions = NonNullable<Parameters<typeof import('../../../src/adapters/forgejo/forgejo-pr.js').createPr>[3]>;
import type { PushReviewRefOptions } from "../../../src/adapters/forgejo/forgejo-git.js";
import { forgejoApiFixture } from '../../fixtures/forgejo-api.js';
// Historical regression provenance: TASK-1049, TASK-1080.
// Behavior-owned suite (TASK-2622.09, integration-ci): force-push safety and syncMerged hardening —
// review-ref force push (task-1049) and stale-info retry capture (task-1080). Legacy case names unchanged.
import test, { mock, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mockModule, installModuleMocks } from '../../lib/module-mock.js';
import { withReviewMutationContext } from '../../helpers/mission-mutation-context.js';
import { missionExecutionContext } from '../../fixtures/mission-execution-context.js';

// Declaration order is load-bearing: installModuleMocks relinks modules in this order, so a
// module must be declared after the modules it depends on (merged from every section below).
mockModule('../../../src/adapters/git/git.js', import.meta.url);
mockModule('../../../src/adapters/forgejo/forgejo-git.js', import.meta.url);
mockModule('../../../src/adapters/forgejo/forgejo-pr.js', import.meta.url);
mockModule('../../../src/adapters/forgejo/forgejo.js', import.meta.url);
mockModule('../../../src/adapters/cli/commands/rebase.js', import.meta.url);
mockModule('../../../src/adapters/review/review-commands.js', import.meta.url);
await installModuleMocks();
const { ReviewCommandUseCase } = await import('../../../src/application/review-command-use-case.js');
const { createReviewCommand } = await import('../../../src/interfaces/cli/review.js');

// ---- task-1049 review ref force push (consolidated from test/task-1049-force-push.test.ts, TASK-2622.09) ----
describe("review ref force push", () => {
  const git = mockModule<typeof import('../../../src/adapters/git/git.js')>('../../../src/adapters/git/git.js', import.meta.url);
  // Sub-modules must be declared so they re-link with the facaded git binding
  // (forgejo.ts is a barrel that re-exports from these; without re-linking them,
  // their internal git imports stay bound to the original module).
  const forgejoGit = mockModule<typeof import('../../../src/adapters/forgejo/forgejo-git.js')>('../../../src/adapters/forgejo/forgejo-git.js', import.meta.url);
  const forgejoPr = mockModule<typeof import('../../../src/adapters/forgejo/forgejo-pr.js')>('../../../src/adapters/forgejo/forgejo-pr.js', import.meta.url);
  const createPrModule = mockModule<typeof import('../../../src/adapters/forgejo/forgejo.js')>('../../../src/adapters/forgejo/forgejo.js', import.meta.url);
  const rebaseModule = mockModule<typeof import('../../../src/adapters/cli/commands/rebase.js')>('../../../src/adapters/cli/commands/rebase.js', import.meta.url);
  const reviewModule = mockModule<typeof import('../../../src/adapters/review/review-commands.js')>('../../../src/adapters/review/review-commands.js', import.meta.url);

  const { createPr, pushReviewRef } = createPrModule;
  const rebase = (args: Parameters<typeof rebaseModule.default>[0], options: Parameters<typeof rebaseModule.default>[1] = {}) =>
    rebaseModule.default(args, {
      ...options,
      resolveExecutionContextFn: options.resolveExecutionContextFn ?? ((slug, root) => ({
        ok: true,
        context: missionExecutionContext({ missionId: slug, missionWorktree: options.rootDir ?? root, baseWorktree: options.rootDir ?? root }),
      })),
    });
  const review = (args: string[], options: NonNullable<Parameters<typeof reviewModule.createReviewWorkflowAdapter>[0]> = {}) =>
    createReviewCommand(new ReviewCommandUseCase(reviewModule.createReviewWorkflowAdapter(withReviewMutationContext(options))))(args, options);
  const { mock } = test;
  const serialTest = (name: string|undefined, fn: test.TestFn|undefined) => test(name, { concurrency: false }, fn);

  const FAKE_ROOT = `/tmp/fake-root-${process.pid}`;


  test.afterEach(() => {
    mock.restoreAll();
  });

  // Set env var before requiring modules that might use it at top level or during execution
  const previousPrimaryWorktree = process.env.PRIMARY_WORKTREE;
  process.env.PRIMARY_WORKTREE = FAKE_ROOT;
  test.after(() => {
    if (previousPrimaryWorktree === undefined) delete process.env.PRIMARY_WORKTREE;
    else process.env.PRIMARY_WORKTREE = previousPrimaryWorktree;
  });

  serialTest('createPr includes explicit force-with-lease sha when forceWithLease is true', (t) => {
    const branch = 'mission/task-1049';
    const user = 'gemini';
    const token = 'fake-token';
    const rootDir = FAKE_ROOT;

    let pushArgs: (string | string)[] = [];
    mock.method(git, 'git', (args: Parameters<(typeof git)["git"]>[0]) => {
      if (args.includes('branch') && args.includes('--list')) return { signal: null, stderr: '',  status: 0, stdout: 'main\n' };
      if (args.includes('rev-parse') && args.at(-1) === 'refs/heads/main^{commit}') return { signal: null, stderr: '', status: 0, stdout: 'main-sha\n' };
      if (args.includes('rev-parse') && args.at(-1) === 'refs/remotes/review/main') return { signal: null, stderr: '', status: 0, stdout: 'main-sha\n' };
      if (args.includes('rev-parse') && args.includes(`refs/remotes/review/${branch}^{commit}`)) {
        return { signal: null,  status: 0, stdout: 'lease-sha\n', stderr: '' };
      }
      if (args.includes('push') && args.includes(branch)) {
        pushArgs = args;
      }
      return { signal: null,  status: 0, stdout: '', stderr: '' };
    });

    const apiCall = mock.fn(forgejoApiFixture((method, apiPath) => {
      if (method === 'GET' && apiPath.includes('/pulls?state=open')) {
        return { ok: true as const, data: [] };
      }
      if (method === 'GET' && apiPath.includes('/pulls?state=all')) {
        return { ok: true as const, data: [] };
      }
      if (method === 'POST' && apiPath === '/pulls') {
        return { ok: true as const, data: { html_url: 'http://pr/1049', number: 1049 } };
      }
      return { ok: false as const };
    }));

    const result = createPr(branch, user, token, { rootDir, apiCall, log: () => {}, forceWithLease: true });
    assert.strictEqual(result.ok, true);
    assert.ok(
      pushArgs.includes(`--force-with-lease=refs/heads/${branch}:lease-sha`),
      'git push should include an explicit force-with-lease sha'
    );
  });

  serialTest('createPr does NOT include --force-with-lease when forceWithLease is false', (t) => {
    const branch = 'mission/task-1049';
    const user = 'gemini';
    const token = 'fake-token';
    const rootDir = FAKE_ROOT;

    let pushArgs: (string | string)[] = [];
    mock.method(git, 'git', (args: Parameters<(typeof git)["git"]>[0]) => {
      if (args.includes('branch') && args.includes('--list')) return { signal: null, stderr: '',  status: 0, stdout: 'main\n' };
      if (args.includes('rev-parse') && args.at(-1) === 'refs/heads/main^{commit}') return { signal: null, stderr: '', status: 0, stdout: 'main-sha\n' };
      if (args.includes('rev-parse') && args.at(-1) === 'refs/remotes/review/main') return { signal: null, stderr: '', status: 0, stdout: 'main-sha\n' };
      if (args.includes('push') && args.includes(branch)) {
        pushArgs = args;
      }
      return { signal: null, stderr: '',  status: 0, stdout: '' };
    });

    const apiCall = mock.fn(forgejoApiFixture((method, apiPath) => {
      if (method === 'GET' && apiPath.includes('/pulls?state=open')) {
        return { ok: true as const, data: [] };
      }
      if (method === 'GET' && apiPath.includes('/pulls?state=all')) {
        return { ok: true as const, data: [] };
      }
      if (method === 'POST' && apiPath === '/pulls') {
        return { ok: true as const, data: { html_url: 'http://pr/1049', number: 1049 } };
      }
      return { ok: false as const };
    }));

    const result = createPr(branch, user, token, { rootDir, apiCall, log: () => {}, forceWithLease: false });
    assert.strictEqual(result.ok, true);
    assert.ok(!pushArgs.includes('--force-with-lease'), 'git push should NOT include --force-with-lease');
  });

  serialTest('pushReviewRef prioritizes forceWithLease over force', (t) => {
    let pushArgs: (string | string)[] = [];
    mock.method(git, 'git', (args: Parameters<(typeof git)["git"]>[0]) => {
      if (args.includes('push')) {
        pushArgs = args;
      }
      return { signal: null, stdout: '', stderr: '',  status: 0 };
    });

    // forceWithLease: true, force: true -> --force-with-lease
    pushReviewRef('src', 'dest', '/tmp', { force: true, forceWithLease: true });
    assert.ok(pushArgs.includes('--force-with-lease'));
    assert.ok(!pushArgs.includes('--force'));

    // forceWithLease: false, force: true -> --force
    pushReviewRef('src', 'dest', '/tmp', { force: true, forceWithLease: false });
    assert.ok(!pushArgs.includes('--force-with-lease'));
    assert.ok(pushArgs.includes('--force'));

    // forceWithLease: true, force: false -> --force-with-lease
    pushReviewRef('src', 'dest', '/tmp', { force: false, forceWithLease: true });
    assert.ok(pushArgs.includes('--force-with-lease'));
    assert.ok(!pushArgs.includes('--force'));
  });

  serialTest('review --push --force passes force:true to pushRound', async (t) => {
    const pushRoundArgs: { value: Parameters<NonNullable<NonNullable<Parameters<typeof review>[1]>['pushRoundFn']>>[1] | null } = { value: null };
    const options: NonNullable<Parameters<typeof review>[1]> = {
      rootDir: FAKE_ROOT,
      inferSlugFn: (s) => s || 'task-1049',
      pushRoundFn: (slug, opts) => { pushRoundArgs.value = opts; },
      exit: () => {},
      log: () => {},
      error: () => {}
    };

    await review(['task-1049', '--push', '--force'], options);
    assert.ok(pushRoundArgs.value != null);
    assert.strictEqual(pushRoundArgs.value.force, true);

    await review(['task-1049', '--push'], options);
    assert.ok(pushRoundArgs.value != null);
    assert.strictEqual(pushRoundArgs.value.force, false);
  });

  serialTest('rebase --push calls createPrFn with forceWithLease:true on success', async (t) => {

    const createPrOptions: { value: ForgejoOptions | null | undefined } = { value: null };
    const options = {
      inferSlugFn: (s) => s || 'task-1049',
      getCurrentBranchFn: () => 'mission/task-1049',
      findMissionDirFn: () => `${FAKE_ROOT}/docs/missions/2026/task-1049`,
      findMissionAreaFn: () => 'workflow',
      gitFn: (args) => {
        if (args.includes('branch') && args.includes('--list')) return { signal: null,  status: 0, stdout: 'main\n', stderr: '' };
        if (args.includes('rebase')) {
          if (args.includes('main')) return { signal: null,  status: 0, stdout: '', stderr: '' };
          return { signal: null,  status: 0, stdout: '', stderr: '' };
        }
        if (args.includes('fetch')) return { signal: null,  status: 0, stdout: '', stderr: '' };
        return { signal: null,  status: 0, stdout: '', stderr: '' };
      },
      createPrFn: (branch, user, token, opts) => {
        createPrOptions.value = opts;
        return { ok: true as const, url: 'http://pr/1049' };
      },
      fetchReviewBranchFn: () => ({ signal: null,  status: 0, stdout: '', stderr: '' }),
      isForgejoReviewEnabledFn: () => true,
      readTokenFn: () => 'fake-token',
      resolveForgejoUserFn: () => 'gemini',
      exitFn: () => {}
    } satisfies NonNullable<Parameters<typeof rebase>[1]>;

    await rebase(['task-1049', '--push'], options);
    assert.ok(createPrOptions.value != null);
    assert.strictEqual(createPrOptions.value.forceWithLease, true);
  });

  serialTest('rebase without --push does NOT call createPrFn', async (t) => {

    let createPrCalled = false;
    const options = {
      inferSlugFn: (s) => s || 'task-1049',
      getCurrentBranchFn: () => 'mission/task-1049',
      findMissionDirFn: () => `${FAKE_ROOT}/docs/missions/2026/task-1049`,
      findMissionAreaFn: () => 'workflow',
      gitFn: (args) => {
        if (args.includes('branch') && args.includes('--list')) return { signal: null,  status: 0, stdout: 'main\n', stderr: '' };
        if (args.includes('rebase')) {
          if (args.includes('main')) return { signal: null,  status: 0, stdout: '', stderr: '' };
          return { signal: null,  status: 0, stdout: '', stderr: '' };
        }
        if (args.includes('fetch')) return { signal: null,  status: 0, stdout: '', stderr: '' };
        return { signal: null,  status: 0, stdout: '', stderr: '' };
      },
      createPrFn: () => {
        createPrCalled = true;
        return { ok: true as const };
      },
      isForgejoReviewEnabledFn: () => true,
      exitFn: () => {}
    } satisfies NonNullable<Parameters<typeof rebase>[1]>;

    await rebase(['task-1049'], options);
    assert.strictEqual(createPrCalled, false);
  });

  serialTest('rebase --push preserves push and dependencies in recursive calls (chained conflicts)', async (t) => {
    const createPrOptions: { value: ForgejoOptions | null | undefined } = { value: null };
    let rebaseAttempts = 0;
    let firstRebaseStarted = false;
    let unmergedFiles: string[] = [];
    const stagedSets: string[][] = [];
    let staged: string[] = [];

    const options = {
      inferSlugFn: (s) => s || 'task-1049',
      getCurrentBranchFn: () => 'mission/task-1049',
      findMissionDirFn: () => `${FAKE_ROOT}/docs/missions/2026/task-1049`,
      findMissionAreaFn: () => 'workflow',
      gitFn: (args) => {
        if (args.includes('branch') && args.includes('--list')) return { signal: null,  status: 0, stdout: 'main\n', stderr: '' };
        if (args.includes('rebase')) {
          if (args.includes('main')) {
            if (!firstRebaseStarted) {
              firstRebaseStarted = true;
              unmergedFiles = ['missions/task-1049/file.md'];
              // First call starts rebase and hits conflict
              return { failureReason: { version: 1, code: 'git-conflict', source: 'git' }, signal: null,  status: 1, stdout: 'CONFLICT (content): Merge conflict in missions/task-1049/file.md', stderr: '' };
            }
            // Recursive call: git rebase main reports "already in progress"
            return { failureReason: { version: 1, code: 'git-conflict', source: 'git' }, signal: null,  status: 1, stdout: 'CONFLICT', stderr: '' };
          }
          if (args.includes('--continue')) {
             stagedSets.push([...staged]); staged = [];
             assert.deepEqual(unmergedFiles, [], 'stage the entire conflict set before continuing');
             rebaseAttempts++;
             if (rebaseAttempts === 1) {
               unmergedFiles = ['missions/task-1049/some-file.js'];
               // First continue: report another conflict to trigger recursion
               return { failureReason: { version: 1, code: 'git-conflict', source: 'git' }, signal: null,  status: 1, stdout: 'CONFLICT (content): Merge conflict in missions/task-1049/some-file.js', stderr: '' };
             }
             // Second continue: success
             return { signal: null,  status: 0, stdout: '', stderr: '' };
          }
          return { signal: null,  status: 0, stdout: '', stderr: '' };
        }
        if (args.includes('fetch')) return { signal: null,  status: 0, stdout: '', stderr: '' };
        if (args.includes('checkout')) return { signal: null,  status: 0, stdout: '', stderr: '' };
        if (args.includes('add')) { staged.push(...args.slice(args.indexOf('add') + 1)); unmergedFiles = unmergedFiles.filter(file => !staged.includes(file)); return { signal: null,  status: 0, stdout: '', stderr: '' }; }
        return { signal: null,  status: 0, stdout: '', stderr: '' };
      },
      detectRebaseStateFn: () => ({ inProgress: firstRebaseStarted && rebaseAttempts < 2, unmergedFiles: [...unmergedFiles] }),
      resolveConflictsFn: () => ({ ok: true as const, conflictFiles: [...unmergedFiles], missionSpecificFiles: [...unmergedFiles], sharedFiles: [] }),
      createPrFn: (branch, user, token, opts) => {
        createPrOptions.value = opts;
        return { ok: true as const, url: 'http://pr/1049' };
      },
      fetchReviewBranchFn: () => ({ signal: null,  status: 0, stdout: '', stderr: '' }),
      isForgejoReviewEnabledFn: () => true,
      readTokenFn: () => 'fake-token',
      resolveForgejoUserFn: () => 'gemini',
      exitFn: () => {}
    } satisfies NonNullable<Parameters<typeof rebase>[1]>;

    // Run with --push
    await rebase(['task-1049', '--push'], options);

    assert.strictEqual(rebaseAttempts, 2, 'Should have attempted rebase continue twice');
    assert.deepEqual(stagedSets, [['missions/task-1049/file.md'], ['missions/task-1049/some-file.js']]);
    assert.ok(createPrOptions.value, 'createPrFn should have been called');
    assert.strictEqual(createPrOptions.value.forceWithLease, true, 'Should have preserved forceWithLease');
  });

  serialTest('rebase --push does NOT push if agent returns success but rebase is still in progress', async (t) => {
    let createPrCalled = false;

    const options = {
      inferSlugFn: (s) => s || 'task-1049',
      getCurrentBranchFn: () => 'mission/task-1049',
      findMissionDirFn: () => `${FAKE_ROOT}/docs/missions/2026/task-1049`,
      findMissionAreaFn: () => 'workflow',
      gitFn: (args) => {
        if (args.includes('branch') && args.includes('--list')) return { signal: null,  status: 0, stdout: 'main\n', stderr: '' };
        if (args.includes('rebase')) {
          if (args.includes('main')) return { failureReason: { version: 1, code: 'git-conflict', source: 'git' }, signal: null,  status: 1, stdout: 'CONFLICT', stderr: '' };
        }
        return { signal: null,  status: 0, stdout: '', stderr: '' };
      },
      resolveConflictsFn: () => ({ ok: true as const, conflictFiles: ['shared.js'], missionSpecificFiles: [], sharedFiles: ['shared.js'] }),
      startAgentFn: async () => ({ agent: 'test-agent', result: { status: 0 } }),
      createPrFn: () => {
        createPrCalled = true;
        return { ok: true as const };
      },
      isForgejoReviewEnabledFn: () => true,
      exitFn: () => {}
    } satisfies NonNullable<Parameters<typeof rebase>[1]>;

    await rebase(['task-1049', '--push'], options);
    assert.strictEqual(createPrCalled, false, 'Should not have pushed because rebase was still in progress');
  });

  serialTest('rebase --push does NOT push when the round exits 0 with a rebase still replaying a commit (TASK-2828)', async (t) => {
    let createPrCalled = false;
    let rebased = false;

    const options = {
      inferSlugFn: (s) => s || 'task-1049',
      getCurrentBranchFn: () => 'mission/task-1049',
      findMissionDirFn: () => `${FAKE_ROOT}/docs/missions/2026/task-1049`,
      findMissionAreaFn: () => 'workflow',
      gitFn: (args) => {
        if (args.includes('branch') && args.includes('--list')) return { signal: null,  status: 0, stdout: 'main\n', stderr: '' };
        if (args.includes('rebase') && args.includes('main')) {
          rebased = true;
          return { signal: null,  status: 0, stdout: 'Already up to date', stderr: '' };
        }
        return { signal: null,  status: 0, stdout: '', stderr: '' };
      },
      // The rebase-state owner answers this from fixed-size metadata. The old probe was
      // `rebase --show-current`, which git prefix-matches to a full current-patch dump.
      detectRebaseStateFn: () => (rebased
        ? { inProgress: true, rebaseHead: 'a'.repeat(40), unmergedFiles: [] }
        : { inProgress: false, rebaseHead: '', unmergedFiles: [] }),
      createPrFn: () => {
        createPrCalled = true;
        return { ok: true as const };
      },
      isForgejoReviewEnabledFn: () => true,
      exitFn: () => {}
    } satisfies NonNullable<Parameters<typeof rebase>[1]>;

    await rebase(['task-1049', '--push'], options);
    assert.strictEqual(createPrCalled, false, 'Should not have pushed because a rebase was still replaying a commit');
  });

  serialTest('createPr fails cleanly (no --force fallback) when stale push persists after fetch+retry', (t) => {
    const branch = 'mission/task-1089';
    const user = 'magnus';
    const token = 'fake-token';
    const rootDir = FAKE_ROOT;

    let pushCallCount = 0;
    let sawForcePush = false;
    mock.method(git, 'git', (args: Parameters<(typeof git)["git"]>[0]) => {
      if (args.includes('branch') && args.includes('--list')) return { signal: null, stderr: '',  status: 0, stdout: 'main\n' };
      if (args.includes('rev-parse') && args.at(-1) === 'refs/heads/main^{commit}') return { signal: null, stderr: '', status: 0, stdout: 'main-sha\n' };
      if (args.includes('rev-parse') && args.at(-1) === 'refs/remotes/review/main') return { signal: null, stderr: '', status: 0, stdout: 'main-sha\n' };
      if (args.includes('rev-parse') && args.includes(`refs/remotes/review/${branch}^{commit}`)) {
        return { signal: null,  status: 0, stdout: 'lease-sha\n', stderr: '' };
      }
      if (args.includes('push') && args.includes(branch)) {
        pushCallCount++;
        if (args.includes('--force') && !args.includes('--force-with-lease')) sawForcePush = true;
        return { failureReason: { version: 1, code: 'git-behind', source: 'git' }, signal: null,  status: 1, stdout: '', stderr: 'error: failed to push some refs stale info' };
      }
      if (args.includes('fetch')) return { signal: null, stderr: '',  status: 0, stdout: '' };
      return { signal: null, stderr: '',  status: 0, stdout: '' };
    });

    mock.method(process.stderr, 'write', () => {});
    mock.method(process.stdout, 'write', () => {});

    const result = createPr(branch, user, token, { rootDir, apiCall: forgejoApiFixture(() => ({ ok: false as const })), log: () => {}, forceWithLease: true });
    assert.strictEqual(result.ok, false, 'Should fail cleanly after two stale rejections');
    assert.strictEqual(pushCallCount, 2, 'Should attempt push exactly twice (no --force fallback)');
    assert.strictEqual(sawForcePush, false, 'Should never attempt a bare --force push');
  });

  serialTest('rebase --push ignores FORGEJO_USER and falls back to task identity', async (t) => {
    const previousUser = process.env.FORGEJO_USER;
    process.env.FORGEJO_USER = 'rebase-override';

    try {
      let resolvedUser: { value: string | null } = { value: null };
      const options = {
        inferSlugFn: (s) => s || 'task-1049',
        getCurrentBranchFn: () => 'mission/task-1049',
        findMissionDirFn: () => `${FAKE_ROOT}/docs/missions/2026/task-1049`,
        findMissionAreaFn: () => 'workflow',
        gitFn: (args) => {
          if (args.includes('branch') && args.includes('--list')) return { signal: null,  status: 0, stdout: 'main\n', stderr: '' };
          return { signal: null,  status: 0, stdout: '', stderr: '' };
        },
        resolveTaskFileFn: (slug) => ({ matches: ['/tmp/task.md'],  ok: true as const, taskFile: '/tmp/task.md' }),
        getTaskImplementerFn: (file) => 'backlog-agent',
        resolveForgejoUserFn: (user) => user || 'fallback-magnus',
        fetchReviewBranchFn: () => ({ signal: null,  status: 0, stdout: '', stderr: '' }),
        isForgejoReviewEnabledFn: () => true,
        createPrFn: (branch, user) => {
          resolvedUser.value = user;
          return { ok: true as const, url: 'http://pr/1049' };
        },
        readTokenFn: () => 'fake-token',
        exitFn: () => {}
      } satisfies NonNullable<Parameters<typeof rebase>[1]>;

      await rebase(['task-1049', '--push'], options);
      assert.strictEqual(resolvedUser.value, 'backlog-agent', 'Should have resolved user from backlog identity');
    } finally {
      if (previousUser) process.env.FORGEJO_USER = previousUser;
      else delete process.env.FORGEJO_USER;
    }
  });
});

// ---- task-1080 syncMerged hardening (consolidated from test/task-1080-sync-merged-hardening.test.ts, TASK-2622.09) ----
describe("syncMerged hardening", () => {
  const syncMergedModule = mockModule<typeof import('../../../src/adapters/forgejo/forgejo.js')>('../../../src/adapters/forgejo/forgejo.js', import.meta.url);

  test.afterEach(() => mock.restoreAll());
  const { syncMerged } = syncMergedModule;
  test('syncMerged retries twice on stale info rejection with strong assertions', (t) => {
    const branch = 'mission/task-1080';
    const mergedCommit = 'abc1234';
    const logMessages: string[] = [];
    const pushCalls: { src: string; dest: string; opts: PushReviewRefOptions | undefined; }[] = [];
    const fetchCalls: { b: string; dir: string | undefined; }[] = [];

    const options = {
      log: (msg) => logMessages.push(msg),
      gitPush: (src, dest, dir, opts) => {
        pushCalls.push({ src, dest, opts });
        if (pushCalls.length === 1) {
          // First push: primary branch (SUCCESS)
          return { signal: null,  status: 0, stdout: '', stderr: '' };
        }
        if (pushCalls.length === 2) {
          // Second push: mission branch (FAIL - stale)
          return { failureReason: { version: 1, code: 'git-behind', source: 'git' }, signal: null,
            status: 1,
            stdout: '',
            stderr: 'error: failed to push some refs to ... stale info'
          };
        }
        if (pushCalls.length === 3) {
          // Third push: mission branch retry after fetch (FAIL - still stale)
          return { failureReason: { version: 1, code: 'git-behind', source: 'git' }, signal: null,
            status: 1,
            stdout: '',
            stderr: 'error: failed to push some refs to ... fetch first'
          };
        }
        // Fourth push: mission branch retry with force (SUCCESS)
        return { signal: null,  status: 0, stdout: '', stderr: '' };
      },
      gitFetch: (b, dir) => {
        fetchCalls.push({ b, dir });
        return { stdout: '', stderr: '', signal: null,  status: 0 };
      },
      verifyCommit: () => ({ stdout: '', stderr: '', signal: null,  status: 0 }),
      resolvePrNumber: () => 123,
      apiCall: forgejoApiFixture(() => ({ ok: true as const })),
      gitDelete: () => ({ stdout: '', stderr: '', signal: null,  status: 0 }),
      // task-2520: reconcile reads the local/Forgejo base SHAs; a stable value for
      // both refs keeps the base in sync so reconciliation is a no-op.
      gitRunner: () => ({ signal: null,  status: 0, stdout: 'same-base-sha', stderr: '' }),
      forgejoUser: 'test-user',
      token: 'test-token'
    } satisfies NonNullable<Parameters<typeof syncMerged>[2]>;

    const result = syncMerged(branch, mergedCommit, options);

    assert.strictEqual(result.ok, true, 'syncMerged should succeed after retries');

    // Verify push sequence
    assert.strictEqual(pushCalls.length, 4, 'Should have 4 push calls (primary, mission, retry1, retry2)');

    // Call 1: Primary branch push
    assert.ok(pushCalls[0].dest.endsWith('main') || pushCalls[0].dest.endsWith('master'), `First push should be to primary branch (actual: ${pushCalls[0].dest})`);

    // Call 2: Mission branch push (initial)
    assert.strictEqual(pushCalls[1].dest, 'refs/heads/mission/task-1080');
    assert.ok(pushCalls[1].opts != null);
    assert.strictEqual(pushCalls[1].opts.forceWithLease, true);

    // Call 3: Mission branch retry 1 (force-with-lease again)
    assert.strictEqual(pushCalls[2].dest, 'refs/heads/mission/task-1080');
    assert.ok(pushCalls[2].opts != null);
    assert.strictEqual(pushCalls[2].opts.forceWithLease, true);

    // Call 4: Mission branch retry 2 (force)
    assert.strictEqual(pushCalls[3].dest, 'refs/heads/mission/task-1080');
    assert.ok(pushCalls[3].opts != null);
    assert.strictEqual(pushCalls[3].opts.force, true);

    // A base reconciliation fetch of the Forgejo primary precedes the branch
    // sync fetches that happen between the stale-retry pushes.
    assert.strictEqual(fetchCalls.length, 3, 'base reconciliation fetches the Forgejo primary, then the branch is fetched between stale retries');
    assert.strictEqual(fetchCalls[0].b, 'main');
    assert.strictEqual(fetchCalls[1].b, 'mission/task-1080');

    // Verify log messages (qualitative assertion)
    assert.ok(logMessages.some(m => m.includes('branch sync rejected as stale')), 'Should log first rejection');
    assert.ok(logMessages.some(m => m.includes('force-with-lease still stale')), 'Should log second rejection');
  });

  test('syncMerged retries stale-info output when the push adapter has no structured reason', () => {
    const pushCalls: { src: string; dest: string; opts: PushReviewRefOptions | undefined; }[] = [];
    const options = {
      log: () => {},
      gitPush: (src, dest, _dir, opts) => {
        pushCalls.push({ src, dest, opts });
        if (pushCalls.length === 1 || pushCalls.length === 3) {
          return { signal: null, status: 0, stdout: '', stderr: '' };
        }
        return {
          signal: null,
          status: 1,
          stdout: '',
          stderr: ' ! [rejected] 4ee9c37c7 -> mission/task-2832 (stale info)\nfel: misslyckades sända vissa referenser'
        };
      },
      gitFetch: () => ({ signal: null, status: 0, stdout: '', stderr: '' }),
      verifyCommit: () => ({ signal: null, status: 0, stdout: '', stderr: '' }),
      resolvePrNumber: () => 809,
      apiCall: forgejoApiFixture(() => ({ ok: true as const })),
      gitDelete: () => ({ signal: null, status: 0, stdout: '', stderr: '' }),
      gitRunner: () => ({ signal: null, status: 0, stdout: 'same-base-sha', stderr: '' }),
      forgejoUser: 'test-user',
      token: 'test-token'
    } satisfies NonNullable<Parameters<typeof syncMerged>[2]>;

    const result = syncMerged('mission/task-2832', '4ee9c37c7', options);

    assert.strictEqual(result.ok, true, 'the stale-info rejection should enter the fetch-and-retry path');
    assert.strictEqual(pushCalls.length, 3, 'primary push, rejected branch push, then branch retry');
    assert.strictEqual(pushCalls[2].opts?.forceWithLease, true);
  });

  test('syncMerged fails to retry if output is not captured (REPRODUCTION)', (t) => {
    const branch = 'mission/task-1080';
    const mergedCommit = 'abc1234';
    const pushCalls: { src: string; dest: string; opts: PushReviewRefOptions | undefined; }[] = [];

    const options = {
      log: () => {},
      gitPush: (src, dest, dir, opts) => {
        pushCalls.push({ src, dest, opts });
        if (pushCalls.length === 1) return { stdout: '', stderr: '', signal: null,  status: 0 };
        // Simulate stdio: inherit behavior (status 1, but no captured output)
        return { signal: null,  status: 1, stdout: '', stderr: '' };
      },
      gitFetch: () => ({ stdout: '', stderr: '', signal: null,  status: 0 }),
      verifyCommit: () => ({ stdout: '', stderr: '', signal: null,  status: 0 }),
      resolvePrNumber: () => 123,
      apiCall: forgejoApiFixture(() => ({ ok: true as const })),
      gitDelete: () => ({ stdout: '', stderr: '', signal: null,  status: 0 }),
      // task-2520: reconcile reads the local/Forgejo base SHAs; a stable value for
      // both refs keeps the base in sync so reconciliation is a no-op.
      gitRunner: () => ({ signal: null,  status: 0, stdout: 'same-base-sha', stderr: '' }),
      forgejoUser: 'test-user',
      token: 'test-token'
    } satisfies NonNullable<Parameters<typeof syncMerged>[2]>;

    const result = syncMerged(branch, mergedCommit, options);

    assert.strictEqual(result.ok, false, 'Should fail because it cannot detect stale state');
    assert.strictEqual(result.error, 'push-branch-failed');
    assert.strictEqual(pushCalls.length, 2, 'Should NOT have retried');
  });
});
