import type { ForgejoApiOptions } from "../../../src/adapters/forgejo/forgejo-types.js";
import { forgejoApiFixture } from '../../fixtures/forgejo-api.js';
import type { PushReviewRefOptions } from "../../../src/adapters/forgejo/forgejo-git.js";



import { resolveConfiguration } from '../../../src/composition/config.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import EventEmitter from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { mockModule, installModuleMocks } from '../../lib/module-mock.js';
const getPrStatusModule = mockModule<typeof import('../../../src/adapters/forgejo/forgejo.js')>('../../../src/adapters/forgejo/forgejo.js', import.meta.url);
const forgejoPrModule = mockModule<typeof import('../../../src/adapters/forgejo/forgejo-pr.js')>('../../../src/adapters/forgejo/forgejo-pr.js', import.meta.url);
const forgejoGitModule = mockModule<typeof import('../../../src/adapters/forgejo/forgejo-git.js')>('../../../src/adapters/forgejo/forgejo-git.js', import.meta.url);
const forgejoAuthModule = mockModule<typeof import('../../../src/adapters/forgejo/forgejo-auth.js')>('../../../src/adapters/forgejo/forgejo-auth.js', import.meta.url);
const git = mockModule<typeof import('../../../src/adapters/git/git.js')>('../../../src/adapters/git/git.js', import.meta.url);
const backlog = mockModule<typeof import('../../../src/adapters/backlog/backlog.js')>('../../../src/adapters/backlog/backlog.js', import.meta.url);
const missionUtils = mockModule<typeof import('../../../src/adapters/filesystem/mission-utils.js')>('../../../src/adapters/filesystem/mission-utils.js', import.meta.url);
const verification = mockModule<typeof import('../../../src/adapters/verification/verification.js')>('../../../src/adapters/verification/verification.js', import.meta.url);
const authenticatedReviewUrlModule = mockModule<typeof import('../../../src/adapters/forgejo/forgejo.js')>('../../../src/adapters/forgejo/forgejo.js', import.meta.url);
await installModuleMocks();
const { getPrStatus, getPrNumber, getPrAuthor, getLatestReviewDecision, syncMerged, createPr, forgejoAvailable, postReview, resolveForgejoUser, getComments, postComment, isForgejoPath, fetchReviewBranch } = getPrStatusModule;
const { resolveForgejoHome, resolveForgejoSettings, resolveTokenFile, readToken } = forgejoAuthModule;
const { authenticatedReviewUrl } = authenticatedReviewUrlModule;
const { mock } = test;

function installVerificationMocks() {
  mock.method(verification, 'captureVerifiedTreeProof', (area: Parameters<(typeof verification)["captureVerifiedTreeProof"]>[0], rootDir: Parameters<(typeof verification)["captureVerifiedTreeProof"]>[1]) => ({
    ok: true as const,
    proof: {
      rootDir: path.resolve(rootDir ?? process.cwd()),
      area,
      command: 'mock-verification',
      commit: 'abc123',
      tree: 'tree123',
      verifiedAt: '2026-01-01T00:00:00.000Z'
    }
  }));
  mock.method(verification, 'assertVerifiedTreeProof', (proof: Parameters<(typeof verification)["assertVerifiedTreeProof"]>[0], rootDir: Parameters<(typeof verification)["assertVerifiedTreeProof"]>[1]) => {
    assert.ok(rootDir);
    const resolvedRoot = path.resolve(rootDir);
    if (!proof || proof.rootDir !== resolvedRoot) {
      return { ok: false as const, error: 'verification proof does not match the tree being published' };
    }
    return { ok: true as const, proof };
  });
}

test.beforeEach(() => {
  installVerificationMocks();
});

test.afterEach(() => {
  mock.restoreAll();
});

test('resolveTokenFile discovers Forgejo tokens from sibling feature-branch worktrees', () => {
  const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'forgejo-worktree-home-'));
  const mainRoot = path.join(sandboxRoot, 'parallix');
  const featureRoot = path.join(sandboxRoot, 'parallix-skunk');
  const missionRoot = path.join(sandboxRoot, 'parallix-task-2208');
  const tokenPath = path.join(featureRoot, '.forgejo-local', 'tokens', 'custom');
  const previousCwd = process.cwd();
  const previousTestContext = process.env.NODE_TEST_CONTEXT;
  const previousForgejoHome = process.env.FORGEJO_HOME;
  try {
    // resolveForgejoHome short-circuits to a safe fallback whenever
    // NODE_TEST_CONTEXT is set (which node --test always sets) unless
    // FORGEJO_HOME is explicit. This test exercises the real discovery
    // logic, so both guards must be lifted for the duration of the test.
    delete process.env.NODE_TEST_CONTEXT;
    delete process.env.FORGEJO_HOME;
    fs.mkdirSync(mainRoot, { recursive: true });
    fs.mkdirSync(missionRoot, { recursive: true });
    fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
    fs.writeFileSync(tokenPath, 'feature-token\n', 'utf8');

    mock.method(missionUtils, 'getPrimaryWorktree', () => mainRoot);
    mock.method(git, 'git', (args: Parameters<(typeof git)["git"]>[0]) => {
      if (args.includes('worktree') && args.includes('--porcelain')) {
        return { signal: null,
          status: 0,
          stdout: [
            `worktree ${mainRoot}`,
            'branch refs/heads/main',
            '',
            `worktree ${featureRoot}`,
            'branch refs/heads/skunkworks',
            '',
            `worktree ${missionRoot}`,
            'branch refs/heads/mission/task-2208',
            '',
          ].join('\n'),
          stderr: '',
        };
      }
      return { signal: null,  status: 0, stdout: '', stderr: '' };
    });

    process.chdir(sandboxRoot);

    assert.equal(resolveForgejoHome(missionRoot, resolveConfiguration(process.env)), path.join(featureRoot, '.forgejo-local'));
    assert.equal(resolveTokenFile('custom', missionRoot, resolveConfiguration(process.env)), tokenPath);
    assert.equal(readToken('custom', missionRoot, resolveConfiguration(process.env)), 'feature-token');
  } finally {
    process.chdir(previousCwd);
    if (previousTestContext !== undefined) process.env.NODE_TEST_CONTEXT = previousTestContext;
    else delete process.env.NODE_TEST_CONTEXT;
    if (previousForgejoHome !== undefined) process.env.FORGEJO_HOME = previousForgejoHome;
    else delete process.env.FORGEJO_HOME;
    fs.rmSync(sandboxRoot, { recursive: true, force: true });
  }
});

test('authenticatedReviewUrl uses the configured standalone review repo', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forgejo-config-url-'));
  try {
    fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({
      product: { name: 'Test Project' },
      adapters: {
        tasks: { provider: 'backlog-md', storage: 'backlog' },
        missions: { baseDir: 'docs/missions', branchPrefix: 'mission/', primaryBranch: 'main', worktreePattern: '../<repo>-<slug>' },
        verification: { command: 'npm test' },
        review: { provider: 'forgejo', baseUrl: 'http://localhost:3300', remote: 'review', repo: 'magnus/testproj' },
        agents: { commandEnvPrefix: 'AUTONOMOUS_REVIEW_' },
      },
    }, null, 2), 'utf8');

    const baseUrl = process.env.FORGEJO_URL || 'http://localhost:3300';
    assert.equal(
      authenticatedReviewUrl('claude', 'token-123', root, resolveConfiguration(process.env)),
      `http://claude:token-123@${baseUrl.replace(/^https?:\/\//, '')}/magnus/testproj.git`
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('createPr uses configured primaryBranch and configured Forgejo repo', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forgejo-config-pr-'));
  try {
    fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({
      product: { name: 'Test Project' },
      adapters: {
        tasks: { provider: 'backlog-md', storage: 'backlog' },
        missions: { baseDir: 'docs/missions', branchPrefix: 'mission/', primaryBranch: 'main', worktreePattern: '../<repo>-<slug>' },
        verification: { command: 'npm test' },
        review: { provider: 'forgejo', baseUrl: 'http://localhost:3300', remote: 'review', repo: 'magnus/testproj' },
        agents: { commandEnvPrefix: 'AUTONOMOUS_REVIEW_' },
      },
    }, null, 2), 'utf8');

    const gitCalls: string[][] = [];
    mock.method(git, 'git', (args: Parameters<(typeof git)["git"]>[0]) => {
      gitCalls.push(args);
      if (args.includes('show-ref')) return { signal: null,  status: 0, stdout: '', stderr: '' };
      if (args.includes('push')) return { signal: null,  status: 0, stdout: '', stderr: '' };
      if (args.includes('rev-parse') && args.at(-1) === 'refs/heads/main^{commit}') return { signal: null, status: 0, stdout: 'main-sha\n', stderr: '' };
      if (args.includes('rev-parse') && args.at(-1) === 'refs/remotes/review/main') return { signal: null, status: 0, stdout: 'main-sha\n', stderr: '' };
      if (args.includes('rev-parse') && args.at(-1) === 'refs/heads/feat/x^{commit}') return { signal: null, status: 0, stdout: 'feat-local-sha\n', stderr: '' };
      if (args.includes('rev-parse') && args.at(-1) === 'refs/remotes/review/feat/x') return { signal: null, status: 0, stdout: 'feat-remote-sha\n', stderr: '' };
      if (args.includes('merge-base') && args.includes('--is-ancestor')) return { signal: null, status: 0, stdout: '', stderr: '' };
      if (args.includes('rev-parse')) return { signal: null,  status: 0, stdout: 'abc123\n', stderr: '' };
      return { signal: null,  status: 0, stdout: '', stderr: '' };
    });

    const apiCalls: { method: string; apiPath: string; token: string | undefined; body: unknown; options: ForgejoApiOptions; }[] = [];
    const apiCall = mock.fn(forgejoApiFixture((method, apiPath, token, body, options = {}) => {
      apiCalls.push({ method, apiPath, token, body, options });
      if (method === 'GET' && apiPath.includes('/pulls?state=open')) return { ok: true as const, data: [] };
      if (method === 'GET' && apiPath.includes('/pulls?state=all')) return { ok: true as const, data: [] };
      if (method === 'POST' && apiPath === '/pulls') {
        return { ok: true as const, data: { html_url: 'http://localhost:3300/magnus/testproj/pulls/1', number: 1 } };
      }
      return { ok: false as const, data: null };
    }));

    const result = createPr('mission/task-200', 'claude', 'token-123', { configuration: resolveConfiguration(process.env), rootDir: root, apiCall, log: () => {}, forceWithLease: true });
    assert.equal(result.ok, true);
    const baseUrl = process.env.FORGEJO_URL || 'http://localhost:3300';
    assert.ok(gitCalls.some(args => args.includes(`http://claude:token-123@${baseUrl.replace(/^https?:\/\//, '')}/magnus/testproj.git`)));
    assert.ok(apiCalls.some(call => call.method === 'POST' && call.body && typeof call.body === 'object' && 'base' in call.body && typeof call.body === 'object' && 'base' in call.body && call.body.base === 'main'));
    assert.ok(apiCalls.every(call => call.options.rootDir === root));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('createPr uses the implementer token for PR APIs and the repo-owner token for git sync when available', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forgejo-owner-api-'));
  const previousHome = process.env.FORGEJO_HOME;
  try {
    fs.mkdirSync(path.join(root, '.forgejo-local', 'tokens'), { recursive: true });
    fs.writeFileSync(path.join(root, '.forgejo-local', 'tokens', 'magnus'), 'owner-token\n', 'utf8');
    fs.writeFileSync(path.join(root, '.forgejo-local', 'tokens', 'claude'), 'reviewer-token\n', 'utf8');
    process.env.FORGEJO_HOME = path.join(root, '.forgejo-local');
    fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({
      product: { name: 'Test Project' },
      adapters: {
        tasks: { provider: 'backlog-md', storage: 'backlog' },
        missions: { baseDir: 'docs/missions', branchPrefix: 'mission/', primaryBranch: 'main', worktreePattern: '../<repo>-<slug>' },
        verification: { command: 'npm test' },
        review: { provider: 'forgejo', baseUrl: 'http://localhost:3300', remote: 'review', repo: 'magnus/testproj' },
        agents: { commandEnvPrefix: 'AUTONOMOUS_REVIEW_' },
      },
    }, null, 2), 'utf8');

    const gitCalls: string[][] = [];
    mock.method(git, 'git', (args: Parameters<(typeof git)["git"]>[0]) => {
      gitCalls.push(args);
      if (args.includes('show-ref')) return { signal: null,  status: 0, stdout: '', stderr: '' };
      if (args.includes('push')) return { signal: null,  status: 0, stdout: '', stderr: '' };
      if (args.includes('rev-parse') && args.at(-1) === 'refs/heads/main^{commit}') return { signal: null, status: 0, stdout: 'main-sha\n', stderr: '' };
      if (args.includes('rev-parse') && args.at(-1) === 'refs/remotes/review/main') return { signal: null, status: 0, stdout: 'main-sha\n', stderr: '' };
      if (args.includes('rev-parse') && args.at(-1) === 'refs/heads/feat/x^{commit}') return { signal: null, status: 0, stdout: 'feat-local-sha\n', stderr: '' };
      if (args.includes('rev-parse') && args.at(-1) === 'refs/remotes/review/feat/x') return { signal: null, status: 0, stdout: 'feat-remote-sha\n', stderr: '' };
      if (args.includes('merge-base') && args.includes('--is-ancestor')) return { signal: null, status: 0, stdout: '', stderr: '' };
      if (args.includes('rev-parse')) return { signal: null,  status: 0, stdout: 'abc123\n', stderr: '' };
      return { signal: null,  status: 0, stdout: '', stderr: '' };
    });

    const apiCalls: { method: string; apiPath: string; token: string | undefined; body: unknown; options: ForgejoApiOptions; }[] = [];
    const apiCall = mock.fn(forgejoApiFixture((method, apiPath, token, body, options = {}) => {
      apiCalls.push({ method, apiPath, token, body, options });
      if (token === 'reviewer-token' && method === 'GET' && apiPath.includes('/pulls?state=open')) return { ok: true as const, data: [] };
      if (token === 'reviewer-token' && method === 'GET' && apiPath.includes('/pulls?state=all')) return { ok: true as const, data: [] };
      if (token === 'reviewer-token' && method === 'POST' && apiPath === '/pulls') {
        return { ok: true as const, data: { html_url: 'http://localhost:3300/magnus/testproj/pulls/9', number: 9 } };
      }
      return { ok: false as const, data: { message: 'The target could not be found.' }, statusCode: 404 };
    }));

    const result = createPr('mission/task-200', 'claude', 'reviewer-token', { configuration: resolveConfiguration(process.env), rootDir: root, apiCall, log: () => {}, forceWithLease: true });
    assert.equal(result.ok, true);
    assert.ok(apiCalls.some(call => call.token === 'reviewer-token' && call.method === 'GET' && call.apiPath.includes('/pulls?state=open')));
    assert.ok(apiCalls.some(call => call.token === 'reviewer-token' && call.method === 'POST' && call.apiPath === '/pulls'));
    const baseUrl = process.env.FORGEJO_URL || 'http://localhost:3300';
    assert.ok(gitCalls.some(args => args.includes(`http://magnus:owner-token@${baseUrl.replace(/^https?:\/\//, '')}/magnus/testproj.git`)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.FORGEJO_HOME;
    else process.env.FORGEJO_HOME = previousHome;
  }
});

test('createPr falls back to the repo-owner token for PR lookup when the implementer token cannot read PRs', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forgejo-owner-lookup-'));
  const previousHome = process.env.FORGEJO_HOME;
  try {
    fs.mkdirSync(path.join(root, '.forgejo-local', 'tokens'), { recursive: true });
    fs.writeFileSync(path.join(root, '.forgejo-local', 'tokens', 'magnus'), 'owner-token\n', 'utf8');
    fs.writeFileSync(path.join(root, '.forgejo-local', 'tokens', 'claude'), 'reviewer-token\n', 'utf8');
    process.env.FORGEJO_HOME = path.join(root, '.forgejo-local');
    fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({
      product: { name: 'Test Project' },
      adapters: {
        tasks: { provider: 'backlog-md', storage: 'backlog' },
        missions: { baseDir: 'docs/missions', branchPrefix: 'mission/', primaryBranch: 'main', worktreePattern: '../<repo>-<slug>' },
        verification: { command: 'npm test' },
        review: { provider: 'forgejo', baseUrl: 'http://localhost:3300', remote: 'review', repo: 'magnus/testproj' },
        agents: { commandEnvPrefix: 'AUTONOMOUS_REVIEW_' },
      },
    }, null, 2), 'utf8');

    mock.method(git, 'git', (args: Parameters<(typeof git)["git"]>[0]) => {
      if (args.includes('show-ref')) return { signal: null,  status: 0, stdout: '', stderr: '' };
      if (args.includes('push')) return { signal: null,  status: 0, stdout: '', stderr: '' };
      if (args.includes('rev-parse')) return { signal: null,  status: 0, stdout: 'abc123\n', stderr: '' };
      return { signal: null,  status: 0, stdout: '', stderr: '' };
    });

    const apiCalls: { method: string; apiPath: string; token: string | undefined; body: unknown; options: ForgejoApiOptions; }[] = [];
    const apiCall = mock.fn(forgejoApiFixture((method, apiPath, token, body, options = {}) => {
      apiCalls.push({ method, apiPath, token, body, options });
      if (token === 'reviewer-token') {
        return { ok: false as const, data: { message: 'permission denied' }, statusCode: 403 };
      }
      if (token === 'owner-token' && method === 'GET' && apiPath.includes('/pulls?state=open')) return { ok: true as const, data: [{ number: 9, head: { ref: 'mission/task-200' } }] };
      if (token === 'owner-token' && method === 'GET' && apiPath === '/pulls/9') return { ok: true as const, data: { html_url: 'http://localhost:3300/magnus/testproj/pulls/9', number: 9 } };
      return { ok: false as const, data: { message: 'unexpected' }, statusCode: 404 };
    }));

    const result = createPr('mission/task-200', 'claude', 'reviewer-token', { configuration: resolveConfiguration(process.env), rootDir: root, apiCall, log: () => {}, forceWithLease: true });
    assert.equal(result.ok, true);
    assert.equal(result.prNumber, 9);
    assert.ok(apiCalls.some(call => call.token === 'reviewer-token' && call.method === 'GET' && call.apiPath.includes('/pulls?state=open')));
    assert.ok(apiCalls.some(call => call.token === 'owner-token' && call.method === 'GET' && call.apiPath.includes('/pulls?state=open')));
    assert.ok(!apiCalls.some(call => call.token === 'reviewer-token' && call.method === 'POST' && call.apiPath === '/pulls'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.FORGEJO_HOME;
    else process.env.FORGEJO_HOME = previousHome;
  }
});

test('createPr reconciles the primary baseline even when PR already exists', (t) => {
  const branch = 'mission/task-098';
  const user = 'gemini';
  const token = 'fake-token';
  const rootDir = '/tmp/fake-root';

  let syncCalled = false;
  // Mocking
  mock.method(git, 'git', (args: Parameters<(typeof git)["git"]>[0]) => {
    if (args.includes('branch') && args.includes('--list')) return { signal: null, stderr: '',  status: 0, stdout: 'main\n' };
    if (args.includes('rev-parse') && args.at(-1) === 'refs/heads/main^{commit}') return { signal: null, stderr: '', status: 0, stdout: 'local-main\n' };
    if (args.includes('rev-parse') && args.at(-1) === 'refs/remotes/review/main') return { signal: null, stderr: '', status: 0, stdout: 'fetched-main\n' };
    if (args.includes('ls-remote')) return { signal: null, status: 0, stdout: 'local-main\trefs/heads/main\n', stderr: '' };
    if (args.includes('merge-base') && args.includes('--is-ancestor')) return { signal: null, stderr: '', status: 0, stdout: '' };
    if (args.includes('push') && args.some(a => typeof a === 'string' && a.endsWith(':refs/heads/main'))) {
      syncCalled = true;
    }
    return { signal: null, stderr: '',  status: 0, stdout: '' };
  });

  const apiCall = mock.fn(forgejoApiFixture((method, apiPath) => {
    if (method === 'GET' && apiPath.includes('/pulls?state=open')) {
      return {
        ok: true as const,
        data: [{ number: 32, head: { ref: branch }, html_url: 'http://pr/32' }]
      };
    }
    if (method === 'GET' && apiPath === '/pulls/32') {
      return { ok: true as const, data: { html_url: 'http://pr/32' } };
    }
    return { ok: false as const };
  }));

  const result = createPr(branch, user, token, { configuration: resolveConfiguration(process.env), rootDir, apiCall, log: () => {} });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.prNumber, 32);
  assert.strictEqual(syncCalled, true, 'primary baseline reconcile should push local main');
});

test('createPr reconciles the primary baseline when PR does not exist', (t) => {
  const branch = 'mission/task-099';
  const user = 'gemini';
  const token = 'fake-token';
  const rootDir = '/tmp/fake-root';

  let syncCalled = false;
  // Mocking
  mock.method(git, 'git', (args: Parameters<(typeof git)["git"]>[0]) => {
    if (args.includes('branch') && args.includes('--list')) return { signal: null, stderr: '',  status: 0, stdout: 'main\n' };
    if (args.includes('rev-parse') && args.at(-1) === 'refs/heads/main^{commit}') return { signal: null, stderr: '', status: 0, stdout: 'local-main\n' };
    if (args.includes('rev-parse') && args.at(-1) === 'refs/remotes/review/main') return { signal: null, stderr: '', status: 0, stdout: 'fetched-main\n' };
    if (args.includes('ls-remote')) return { signal: null, status: 0, stdout: 'local-main\trefs/heads/main\n', stderr: '' };
    if (args.includes('merge-base') && args.includes('--is-ancestor')) return { signal: null, stderr: '', status: 0, stdout: '' };
    if (args.includes('push') && args.some(a => typeof a === 'string' && a.endsWith(':refs/heads/main'))) {
      syncCalled = true;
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
      return { ok: true as const, data: { html_url: 'http://pr/33', number: 33 } };
    }
    return { ok: false as const };
  }));

  const result = createPr(branch, user, token, { configuration: resolveConfiguration(process.env), rootDir, apiCall, log: () => {} });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.prNumber, 33);
  assert.strictEqual(syncCalled, true);
});

test('createPr uses --force-with-lease flag when force: true is specified', (t) => {
  const branch = 'mission/task-100';
  const user = 'gemini';
  const token = 'fake-token';
  const rootDir = '/tmp/fake-root';

  let forceFlagUsed = false;
  // Mocking
  mock.method(git, 'git', (args: Parameters<(typeof git)["git"]>[0]) => {
    if (args.includes('branch') && args.includes('--list')) return { signal: null, stderr: '',  status: 0, stdout: 'main\n' };
    if (args.includes('rev-parse') && args.at(-1) === 'refs/heads/main^{commit}') return { signal: null, stderr: '', status: 0, stdout: 'main-sha\n' };
    if (args.includes('rev-parse') && args.at(-1) === 'refs/remotes/review/main') return { signal: null, stderr: '', status: 0, stdout: 'main-sha\n' };
    if (args.includes('push') && args.includes('--force-with-lease') && args.includes(branch)) {
      forceFlagUsed = true;
    }
    return { signal: null, stderr: '',  status: 0, stdout: '' };
  });

  const apiCall = mock.fn(forgejoApiFixture((method, apiPath) => {
    if (method === 'GET' && apiPath.includes('/pulls?state=open')) {
      return { ok: true as const, data: [{ number: 100, head: { ref: branch } }] };
    }
    if (method === 'GET' && apiPath === '/pulls/100') {
      return { ok: true as const, data: { html_url: 'http://pr/100' } };
    }
    return { ok: false as const };
  }));

  const result = createPr(branch, user, token, { configuration: resolveConfiguration(process.env), rootDir, apiCall, log: () => {}, force: true });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(forceFlagUsed, true, 'git push should include --force-with-lease flag');
});

test('createPr uses explicit force-with-lease sha when forceWithLease is true', (t) => {
  const branch = 'mission/task-100a';
  const user = 'gemini';
  const token = 'fake-token';
  const rootDir = '/tmp/fake-root';

  let pushArgs: (string | string)[] = [];
  mock.method(git, 'git', (args: Parameters<(typeof git)["git"]>[0]) => {
    if (args.includes('branch') && args.includes('--list')) return { signal: null, stderr: '',  status: 0, stdout: 'main\n' };
    if (args.includes('rev-parse') && args.at(-1) === 'refs/heads/main^{commit}') return { signal: null, stderr: '', status: 0, stdout: 'main-sha\n' };
    if (args.includes('rev-parse') && args.at(-1) === 'refs/remotes/review/main') return { signal: null, stderr: '', status: 0, stdout: 'main-sha\n' };
    if (args.includes('rev-parse') && args.includes(`refs/remotes/review/${branch}^{commit}`)) {
      return { signal: null,  status: 0, stdout: 'abc123\n', stderr: '' };
    }
    if (args.includes('push') && args.includes(branch)) {
      pushArgs = args;
    }
    return { signal: null,  status: 0, stdout: '', stderr: '' };
  });

  const apiCall = mock.fn(forgejoApiFixture((method, apiPath) => {
    if (method === 'GET' && apiPath.includes('/pulls?state=open')) return { ok: true as const, data: [] };
    if (method === 'GET' && apiPath.includes('/pulls?state=all')) return { ok: true as const, data: [] };
    if (method === 'POST' && apiPath === '/pulls') {
      return { ok: true as const, data: { html_url: 'http://pr/100a', number: 100 } };
    }
    return { ok: false as const };
  }));

  const result = createPr(branch, user, token, { configuration: resolveConfiguration(process.env), rootDir, apiCall, log: () => {}, forceWithLease: true });
  assert.strictEqual(result.ok, true);
  assert.ok(
    pushArgs.includes(`--force-with-lease=refs/heads/${branch}:abc123`),
    'git push should include an explicit force-with-lease sha'
  );
});

test('createPr fails when review tracking ref is unavailable and origin is no longer a candidate', (t) => {
  const branch = 'mission/task-100b';
  const user = 'gemini';
  const token = 'fake-token';
  const rootDir = '/tmp/fake-root';

  let pushArgs = [];
  mock.method(git, 'git', (args: Parameters<(typeof git)["git"]>[0]) => {
    if (args.includes('branch') && args.includes('--list')) return { signal: null, stderr: '',  status: 0, stdout: 'main\n' };
    if (args.includes('rev-parse') && args.at(-1) === 'refs/heads/main^{commit}') return { signal: null, stderr: '', status: 0, stdout: 'main-sha\n' };
    if (args.includes('rev-parse') && args.at(-1) === 'refs/remotes/review/main') return { signal: null, stderr: '', status: 0, stdout: 'main-sha\n' };
    if (args.includes('rev-parse') && args.includes(`refs/remotes/review/${branch}^{commit}`)) {
      return { signal: null,  status: 128, stdout: '', stderr: 'unknown revision' };
    }
    if (args.includes('push') && args.includes(branch)) {
      pushArgs = args;
    }
    return { signal: null,  status: 0, stdout: '', stderr: '' };
  });

  const apiCall = mock.fn(forgejoApiFixture((method, apiPath) => {
    if (method === 'GET' && apiPath.includes('/pulls?state=open')) return { ok: true as const, data: [] };
    if (method === 'GET' && apiPath.includes('/pulls?state=all')) return { ok: true as const, data: [] };
    if (method === 'POST' && apiPath === '/pulls') {
      return { ok: true as const, data: { html_url: 'http://pr/100b', number: 100 } };
    }
    return { ok: false as const };
  }));

  const result = createPr(branch, user, token, { configuration: resolveConfiguration(process.env), rootDir, apiCall, log: () => {}, forceWithLease: true });
  assert.strictEqual(result.ok, false, 'createPr should fail when no tracking ref is available');
  assert.ok(result.error != null);
  assert.ok(result.error.includes('could not resolve tracking ref'), 'error should mention unresolved tracking ref');
});

test('createPr uses a plain push when the branch is absent from the review remote', (t) => {
  const branch = 'mission/task-999';
  const user = 'claude';
  const token = 'fake-token';
  const rootDir = '/tmp/fake-root';

  let pushArgs: { value: string[] | null } = { value: null };
  mock.method(git, 'git', (args: Parameters<(typeof git)["git"]>[0]) => {
    if (args.includes('branch') && args.includes('--list')) return { signal: null, stderr: '',  status: 0, stdout: 'main\n' };
    if (args.includes('rev-parse') && args.at(-1) === 'refs/heads/main^{commit}') return { signal: null, stderr: '', status: 0, stdout: 'main-sha\n' };
    if (args.includes('rev-parse') && args.at(-1) === 'refs/remotes/review/main') return { signal: null, stderr: '', status: 0, stdout: 'main-sha\n' };
    // First push: the mission branch does not exist on the review remote yet.
    if (args.includes('fetch') && args.some(a => typeof a === 'string' && a.includes(`+refs/heads/${branch}:`))) {
      return { signal: null,  failureReason: { version: 1, code: 'git-remote-missing', source: 'git' }, status: 128, stdout: '', stderr: `fatal: could not find remote ref refs/heads/${branch}` };
    }
    // No tracking ref resolvable (neither review nor origin).
    if (args.includes('rev-parse') && args.some(a => typeof a === 'string' && a.includes(`refs/remotes/review/${branch}`))) {
      return { signal: null,  status: 128, stdout: '', stderr: 'unknown revision' };
    }
    if (args.includes('rev-parse') && args.some(a => typeof a === 'string' && a.includes(`refs/remotes/origin/${branch}`))) {
      return { signal: null,  status: 128, stdout: '', stderr: 'unknown revision' };
    }
    if (args.includes('push') && args.includes(branch)) {
      pushArgs.value = args;
      return { signal: null,  status: 0, stdout: '', stderr: '' };
    }
    return { signal: null,  status: 0, stdout: '', stderr: '' };
  });

  const apiCall = mock.fn(forgejoApiFixture((method, apiPath) => {
    if (method === 'GET' && apiPath.includes('/pulls?state=open')) return { ok: true as const, data: [] };
    if (method === 'GET' && apiPath.includes('/pulls?state=all')) return { ok: true as const, data: [] };
    if (method === 'POST' && apiPath === '/pulls') {
      return { ok: true as const, data: { html_url: 'http://pr/999', number: 999 } };
    }
    return { ok: false as const };
  }));

  const result = createPr(branch, user, token, { configuration: resolveConfiguration(process.env), rootDir, apiCall, log: () => {}, forceWithLease: true });
  assert.strictEqual(result.ok, true);
  assert.ok(pushArgs.value, 'a git push should be attempted');
  assert.ok(pushArgs.value.includes(branch), 'push should target the mission branch');
  assert.ok(
    !pushArgs.value.some((a) => typeof a === 'string' && a.startsWith('--force-with-lease')),
    'first push of a new branch must not use --force-with-lease'
  );
});

test('createPr aborts without pushing when the tracking-ref fetch fails for a non-not-found reason', (t) => {
  const branch = 'mission/task-999';
  const user = 'claude';
  const token = 'fake-token';
  const rootDir = '/tmp/fake-root';

  let pushAttempted = false;
  mock.method(git, 'git', (args: Parameters<(typeof git)["git"]>[0]) => {
    if (args.includes('branch') && args.includes('--list')) return { signal: null, stderr: '',  status: 0, stdout: 'main\n' };
    if (args.includes('rev-parse') && args.at(-1) === 'refs/heads/main^{commit}') return { signal: null, stderr: '', status: 0, stdout: 'main-sha\n' };
    if (args.includes('rev-parse') && args.at(-1) === 'refs/remotes/review/main') return { signal: null, stderr: '', status: 0, stdout: 'main-sha\n' };
    // Mission-branch fetch fails for an auth reason, not a missing ref.
    if (args.includes('fetch') && args.some(a => typeof a === 'string' && a.includes(`+refs/heads/${branch}:`))) {
      return { signal: null,  status: 128, stdout: '', stderr: 'fatal: Authentication failed for review remote' };
    }
    if (args.includes('rev-parse') && args.some(a => typeof a === 'string' && a.includes(`refs/remotes/review/${branch}`))) {
      return { signal: null,  status: 128, stdout: '', stderr: 'unknown revision' };
    }
    if (args.includes('rev-parse') && args.some(a => typeof a === 'string' && a.includes(`refs/remotes/origin/${branch}`))) {
      return { signal: null,  status: 128, stdout: '', stderr: 'unknown revision' };
    }
    if (args.includes('push') && args.includes(branch)) {
      pushAttempted = true;
      return { signal: null,  status: 0, stdout: '', stderr: '' };
    }
    return { signal: null,  status: 0, stdout: '', stderr: '' };
  });

  const apiCall = mock.fn(forgejoApiFixture(() => ({ ok: false as const })));

  const result = createPr(branch, user, token, { configuration: resolveConfiguration(process.env), rootDir, apiCall, log: () => {}, forceWithLease: true });
  assert.strictEqual(result.ok, false);
  assert.ok(result.error && /fetch tracking ref/.test(result.error), 'error should explain the failed tracking-ref fetch');
  assert.strictEqual(pushAttempted, false, 'a non-not-found fetch failure must abort before pushing');
});

test('getPrStatus returns PR details when PR exists', () => {
  const apiCall = mock.fn(forgejoApiFixture((method, apiPath) => {
    if (method === 'GET' && apiPath.includes('/pulls?state=all')) {
      return { ok: true as const, data: [{ number: 41, head: { ref: 'mission/task-081' } }] };
    }
    if (method === 'GET' && apiPath === '/pulls/41') {
      return {
        ok: true as const,
        data: {
          number: 41,
          title: 'Mission task-081',
          state: 'open',
          merged: false,
          html_url: 'http://localhost:3300/example'
        }
      };
    }
    return { ok: false as const };
  }));

  const pr = getPrStatus('mission/task-081', '/tmp', { configuration: resolveConfiguration(process.env), token: 'fake-token', apiCall });
  assert.equal(pr.exists, true);
  assert.equal(pr.number, 41);
  assert.equal(pr.state, 'open');
  assert.equal(pr.merged, false);
});

test('getComments returns null when the comment APIs fail', async () => {
  const logs: string[] = [];
  const apiCall = mock.fn(forgejoApiFixture((method, apiPath) => {
    if (method === 'GET' && apiPath.includes('/pulls?state=open')) {
      return { ok: true as const, data: [{ number: 121, head: { ref: 'mission/task-121' } }] };
    }
    if (method === 'GET' && apiPath.startsWith('/issues/121/comments')) {
      return { ok: false as const, data: null };
    }
    if (method === 'GET' && apiPath.startsWith('/pulls/121/reviews')) {
      return { ok: true as const, data: [] };
    }
    return { ok: false as const, data: null };
  }));

  const comments = await getComments('mission/task-121', 'fake-token', { configuration: resolveConfiguration(process.env),
    apiCall,
    log: message => logs.push(message)
  });

  assert.equal(comments, null);
  const failureLog = logs.find(message => message.includes('getComments API failure'));
  assert.strictEqual(failureLog, 'getComments API failure: issueCommentsRes.ok=false, reviewsRes.ok=true');
});

test('getComments failure path works with the production default logger', async () => {
  const apiCall = mock.fn(forgejoApiFixture((method, apiPath) => {
    if (method === 'GET' && apiPath.includes('/pulls?state=open')) {
      return { ok: true as const, data: [{ number: 121, head: { ref: 'mission/task-121' } }] };
    }
    if (method === 'GET' && apiPath.startsWith('/issues/121/comments')) {
      return { ok: false as const, data: null };
    }
    if (method === 'GET' && apiPath.startsWith('/pulls/121/reviews')) {
      return { ok: true as const, data: [] };
    }
    return { ok: false as const, data: null };
  }));

  const comments = await getComments('mission/task-121', 'fake-token', { configuration: resolveConfiguration(process.env), apiCall });

  assert.equal(comments, null);
});

test('getComments keeps using the fallback token after PR lookup succeeds', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'forgejo-comments-fallback-'));
  const previousUser = process.env.FORGEJO_USER;
  const previousHome = process.env.FORGEJO_HOME;
  process.env.FORGEJO_USER = 'codex';
  process.env.FORGEJO_HOME = tmpRoot;
  fs.mkdirSync(path.join(tmpRoot, 'tokens'), { recursive: true });
  fs.writeFileSync(path.join(tmpRoot, 'tokens', 'custom'), 'custom-token\n', 'utf8');

  const taskFile = path.join(process.cwd(), 'backlog', 'tasks', 'task-204 - comments fallback test.md');
  fs.mkdirSync(path.dirname(taskFile), { recursive: true });
  fs.writeFileSync(taskFile, `---
id: TASK-204
title: test
status: review
assignee: [custom]
---
`, 'utf8');

  try {
    const calls: { method: string; apiPath: string; token: string | undefined; }[] = [];
    const comments = await getComments('mission/task-204', 'codex-token', { configuration: resolveConfiguration(process.env),
      apiCall: forgejoApiFixture((method, apiPath, token) => {
        calls.push({ method, apiPath, token });
        if (method === 'GET' && apiPath.includes('/pulls?state=open')) {
          if (token === 'codex-token') return { ok: true as const, data: [], status: 0 };
          if (token === 'custom-token') {
            return { ok: true as const, data: [{ number: 204, head: { ref: 'mission/task-204' } }], status: 0 };
          }
        }
        if (method === 'GET' && apiPath.startsWith('/issues/204/comments')) {
          if (token !== 'custom-token') return { ok: false as const, data: null, status: 401 };
          return {
            ok: true as const,
            data: [{ user: { login: 'custom' }, created_at: '2026-05-22T10:00:00Z', body: 'resolved' }],
            status: 0
          };
        }
        if (method === 'GET' && apiPath.startsWith('/pulls/204/reviews')) {
          if (token !== 'custom-token') return { ok: false as const, data: null, status: 401 };
          return { ok: true as const, data: [], status: 0 };
        }
        return { ok: false as const, data: null, status: 404 };
      })
    });

    assert.ok(comments != null);
    assert.equal(comments.length, 1);
    assert.equal(comments[0].user, 'custom');
    assert.ok(calls.some(call => call.apiPath.startsWith('/issues/204/comments?') && call.token === 'custom-token'));
    assert.ok(calls.some(call => call.apiPath.startsWith('/pulls/204/reviews?') && call.token === 'custom-token'));
  } finally {
    fs.rmSync(taskFile, { force: true });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    if (previousUser === undefined) delete process.env.FORGEJO_USER;
    else process.env.FORGEJO_USER = previousUser;
    if (previousHome === undefined) delete process.env.FORGEJO_HOME;
    else process.env.FORGEJO_HOME = previousHome;
  }
});

test('getComments preserves provider identities and review context for reconciliation', async () => {
  const comments = await getComments('mission/task-2641', 'token', { configuration: resolveConfiguration(process.env),
    apiCall: forgejoApiFixture((method, apiPath) => {
      if (method === 'GET' && apiPath.includes('/pulls?state=open')) {
        return { ok: true as const, data: [{ number: 2641, head: { ref: 'mission/task-2641' } }] };
      }
      if (method === 'GET' && apiPath.startsWith('/issues/2641/comments')) {
        return { ok: true as const, data: [{ id: 1, user: { login: 'operator', type: 'user' }, created_at: '2026-10-05T10:00:00Z', updated_at: '2026-10-05T10:01:00Z', body: 'Context only' }] };
      }
      if (method === 'GET' && apiPath.startsWith('/pulls/2641/reviews?')) {
        return { ok: true as const, data: [{ id: 42, user: { login: 'operator', type: 'user' }, created_at: '2026-10-05T10:02:00Z', updated_at: '2026-10-05T10:03:00Z', submitted_at: '2026-10-05T10:02:30Z', body: 'Please repair', state: 'REQUEST_CHANGES', dismissed: true }] };
      }
      if (method === 'GET' && apiPath === '/pulls/2641/reviews/42/comments') {
        return { ok: true as const, data: [{ id: 43, user: { login: 'forgejo[bot]', type: 'bot' }, created_at: '2026-10-05T10:04:00Z', updated_at: '2026-10-05T10:05:00Z', body: 'Inline detail', path: 'src/review.ts', original_line: 9 }] };
      }
      return { ok: false as const, data: null };
    }),
  });

  assert.deepEqual(comments, [
    { kind: 'issue-comment', id: '1', user: 'operator', isBot: false, created: '2026-10-05T10:00:00Z', updated: '2026-10-05T10:01:00Z', body: 'Context only' },
    { kind: 'review', id: '42', user: 'operator', isBot: false, created: '2026-10-05T10:02:30Z', updated: '2026-10-05T10:03:00Z', body: 'Please repair', state: 'REQUEST_CHANGES', dismissed: true },
    { kind: 'inline-comment', id: '43', reviewId: '42', user: 'forgejo[bot]', isBot: true, created: '2026-10-05T10:04:00Z', updated: '2026-10-05T10:05:00Z', body: 'Inline detail', state: 'REQUEST_CHANGES', dismissed: true, location: 'src/review.ts:9' },
  ]);
});

test('getComments follows provider pages by progress before publication-marker reconciliation (PX-0054.02 F1)', async () => {
  const calls: string[] = [];
  const pageOne = [{ id: 1, body: 'old 1' }, { id: 2, body: 'old 2' }];
  const comments = await getComments('mission/task-5412', 'token', { configuration: resolveConfiguration(process.env),
    apiCall: forgejoApiFixture((method, apiPath) => {
      calls.push(apiPath);
      if (method === 'GET' && apiPath.includes('/pulls?state=open')) {
        return { ok: true as const, data: [{ number: 5412, head: { ref: 'mission/task-5412' } }] };
      }
      if (apiPath === '/issues/5412/comments?limit=50&page=1') return { ok: true as const, data: pageOne };
      if (apiPath === '/issues/5412/comments?limit=50&page=2') {
        return { ok: true as const, data: [{ id: 3, body: '<!-- parallix-publication:older-marker -->' }] };
      }
      if (apiPath === '/issues/5412/comments?limit=50&page=3') return { ok: true as const, data: [] };
      if (apiPath === '/pulls/5412/reviews?limit=50&page=1') return { ok: true as const, data: [] };
      return { ok: false as const, data: null };
    }),
  });

  assert.equal(comments?.length, 3);
  assert.match(comments?.at(-1)?.body ?? '', /older-marker/);
  assert.ok(calls.includes('/issues/5412/comments?limit=50&page=2'));
});

test('getComments stops when a provider ignores pagination without wedging recovery (PX-0054.02 F1)', async () => {
  const calls: string[] = [];
  const repeated = Array.from({ length: 30 }, (_, index) => ({ id: index + 1, body: `old ${index + 1}` }));
  const comments = await getComments('mission/task-5413', 'token', { configuration: resolveConfiguration(process.env),
    apiCall: forgejoApiFixture((method, apiPath) => {
      calls.push(apiPath);
      if (method === 'GET' && apiPath.includes('/pulls?state=open')) {
        return { ok: true as const, data: [{ number: 5413, head: { ref: 'mission/task-5413' } }] };
      }
      if (apiPath.startsWith('/issues/5413/comments?')) return { ok: true as const, data: repeated };
      if (apiPath.startsWith('/pulls/5413/reviews?')) return { ok: true as const, data: [] };
      return { ok: false as const, data: null };
    }),
  });

  assert.equal(comments?.length, 30);
  assert.deepEqual(calls.filter(call => call.startsWith('/issues/5413/comments?')), [
    '/issues/5413/comments?limit=50&page=1',
    '/issues/5413/comments?limit=50&page=2',
  ]);
});

test('resolveForgejoUser defaults to human when FORGEJO_USER is unset', () => {
  const previous = process.env.FORGEJO_USER;
  delete process.env.FORGEJO_USER;
  try {
    assert.equal(resolveForgejoUser(undefined, resolveConfiguration(process.env)), 'human');
    assert.equal(resolveForgejoUser('codex', resolveConfiguration(process.env)), 'codex');
  } finally {
    if (previous === undefined) delete process.env.FORGEJO_USER;
    else process.env.FORGEJO_USER = previous;
  }
});

test('getLatestReviewDecision keeps using the fallback token after PR lookup succeeds', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'forgejo-review-fallback-'));
  const previousUser = process.env.FORGEJO_USER;
  const previousHome = process.env.FORGEJO_HOME;
  process.env.FORGEJO_USER = 'codex';
  process.env.FORGEJO_HOME = tmpRoot;
  fs.mkdirSync(path.join(tmpRoot, 'tokens'), { recursive: true });
  fs.writeFileSync(path.join(tmpRoot, 'tokens', 'custom'), 'custom-token\n', 'utf8');

  const taskFile = path.join(process.cwd(), 'backlog', 'tasks', 'task-205 - review fallback test.md');
  fs.mkdirSync(path.dirname(taskFile), { recursive: true });
  fs.writeFileSync(taskFile, `---
id: TASK-205
title: test
status: review
assignee: [custom]
---
`, 'utf8');

  try {
    const calls: { method: string; apiPath: string; token: string | undefined; }[] = [];
    const decision = getLatestReviewDecision('mission/task-205', { configuration: resolveConfiguration(process.env),
      token: 'codex-token',
      apiCall: forgejoApiFixture((method, apiPath, token) => {
        calls.push({ method, apiPath, token });
        if (method === 'GET' && apiPath.includes('/pulls?state=open')) {
          if (token === 'codex-token') return { ok: true as const, data: [], status: 0 };
          if (token === 'custom-token') {
            return { ok: true as const, data: [{ number: 205, head: { ref: 'mission/task-205' } }], status: 0 };
          }
        }
        if (method === 'GET' && apiPath === '/pulls/205/reviews') {
          if (token !== 'custom-token') return { ok: false as const, data: null, status: 401 };
          return {
            ok: true as const,
            data: [{ state: 'APPROVED', submitted_at: '2026-05-22T10:00:00Z', user: { login: 'custom' } }],
            status: 0
          };
        }
        return { ok: false as const, data: null, status: 404 };
      })
    });

    assert.deepEqual(decision, {
      approvalHolders: ['custom'],
      ok: true,
      prNumber: 205,
      reviewState: 'APPROVED',
      defaultUserApproved: false
    });
    assert.ok(calls.some(call => call.apiPath === '/pulls/205/reviews' && call.token === 'custom-token'));
  } finally {
    fs.rmSync(taskFile, { force: true });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    if (previousUser === undefined) delete process.env.FORGEJO_USER;
    else process.env.FORGEJO_USER = previousUser;
    if (previousHome === undefined) delete process.env.FORGEJO_HOME;
    else process.env.FORGEJO_HOME = previousHome;
  }
});

test('getPrStatus and syncMerged share the same FORGEJO_USER fallback contract', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'forgejo-user-fallback-'));
  const previousUser = process.env.FORGEJO_USER;
  const previousHome = process.env.FORGEJO_HOME;
  delete process.env.FORGEJO_USER;
  process.env.FORGEJO_HOME = tmpRoot;
  fs.mkdirSync(path.join(tmpRoot, 'tokens'), { recursive: true });
  fs.writeFileSync(path.join(tmpRoot, 'tokens', 'human'), 'fallback-token\n', 'utf8');

  try {
    const statusCalls: { method: string; apiPath: string; token: string | undefined; }[] = [];
    const pr = getPrStatus('mission/task-081', '/tmp', { configuration: resolveConfiguration(process.env),
      apiCall: forgejoApiFixture((method, apiPath, token) => {
        statusCalls.push({ method, apiPath, token });
        if (method === 'GET' && apiPath.includes('/pulls?state=all')) {
          return { ok: true as const, data: [{ number: 41, head: { ref: 'mission/task-081' } }] };
        }
        if (method === 'GET' && apiPath === '/pulls/41') {
          return {
            ok: true as const,
            data: { number: 41, title: 'Mission task-081', state: 'open', merged: false, html_url: 'http://localhost:3300/example' }
          };
        }
        return { ok: false as const, data: null, status: 1 };
      })
    });
    assert.equal(pr.exists, true);
    assert.ok(statusCalls.every(call => call.token === 'fallback-token'));

    const mergeCalls: ({ type: "resolve-pr"; token: string; } | { type: "api"; method: string; apiPath: string; token: string | undefined; body: unknown; })[] = [];
    const merged = syncMerged('mission/task-081', 'abc123', { configuration: resolveConfiguration(process.env),
      resolvePrNumber(branch, token) {
        mergeCalls.push({ type: 'resolve-pr' as const, token });
        return 41;
      },
      apiCall: forgejoApiFixture((method, apiPath, token, body) => {
        mergeCalls.push({ type: 'api' as const, method, apiPath, token, body });
        if (method === 'POST' && apiPath === '/pulls/41/merge') {
          return { ok: true as const, data: { merged: true }, status: 0 };
        }
        return { ok: false as const, data: null, status: 1 };
      }),
      // task-2545: benign gitRunner so reconcileForgejoBase never touches the
      // real checkout (clean runner has no review remote). Same contract as the
      // other syncMerged fixtures above.
      gitRunner: () => ({ stderr: '', signal: null,  stdout: 'shared-base-sha', status: 0 }),
      verifyCommit() {
        return { stdout: '', stderr: '', signal: null,  status: 0 };
      },
      gitPush() {
        return { stdout: '', stderr: '', signal: null,  status: 0 };
      },
      gitFetch() {
        return { stdout: '', stderr: '', signal: null,  status: 0 };
      },
      gitDelete() {
        return { stdout: '', stderr: '', signal: null,  status: 0 };
      },
      log() {}
    });
    assert.equal(merged.ok, true);
    assert.ok(mergeCalls.every(call => call.token === 'fallback-token'));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    if (previousUser === undefined) delete process.env.FORGEJO_USER;
    else process.env.FORGEJO_USER = previousUser;
    if (previousHome === undefined) delete process.env.FORGEJO_HOME;
    else process.env.FORGEJO_HOME = previousHome;
  }
});

test('getPrStatus reports missing PRs without throwing', () => {
  const apiCall = mock.fn(forgejoApiFixture(() => ({ ok: true as const, data: [] })));

  const pr = getPrStatus('mission/task-081', '/tmp', { configuration: resolveConfiguration(process.env), token: 'fake-token', apiCall });
  assert.equal(pr.exists, false);
  assert.match(pr.raw, /no PR found/i);
});

test('getPrStatus retains a failed PR lookup without inventing sandbox attribution', () => {
  const apiCall = mock.fn(forgejoApiFixture((method, apiPath) => {
    if (method === 'GET' && apiPath.includes('/pulls?state=all')) {
      return { ok: true as const, data: [{ number: 42, head: { ref: 'mission/task-104' } }] };
    }
    if (method === 'GET' && apiPath === '/pulls/42') {
      return { ok: false as const, data: null, status: 7 };
    }
    return { ok: false as const };
  }));

  const pr = getPrStatus('mission/task-104', '/tmp', { configuration: resolveConfiguration(process.env),
    token: 'fake-token',
    apiCall
  });

  assert.equal(pr.exists, false);
  assert.equal(pr.error, 'api-failed');
  assert.match(pr.raw, /failed to resolve PR/);
  assert.doesNotMatch(pr.raw, /Codex runtime/i);
});

test('getPrStatus surfaces Forgejo authentication failures clearly', () => {
  const apiCall = mock.fn(forgejoApiFixture(() => ({
    ok: false as const,
    data: { message: 'user does not exist [uid: 0, name: ]' },
    status: 0,
    statusCode: 401,
  })));

  const pr = getPrStatus('mission/task-104', '/tmp', { configuration: resolveConfiguration(process.env),
    token: 'fake-token',
    apiCall,
  });

  assert.equal(pr.exists, false);
  assert.equal(pr.error, 'api-failed');
  assert.match(pr.raw, /authentication failed \(401\)/i);
});

test('syncMerged pushes landed commit, marks PR merged, and deletes the remote branch', () => {
  const calls: ({ type: "resolve-pr"; branch: string; token: string; } | { type: "api"; method: string; apiPath: string; token: string | undefined; body: unknown; } | { type: "verify"; commit: string; rootDir: string | undefined; } | { type: "push"; sourceRef: string; destinationRef: string; rootDir: string | undefined; } | { type: "fetch"; branch: string; rootDir: string | undefined; } | { type: "delete"; branch: string; rootDir: string | undefined; } | { type: "log"; message: string; })[] = [];
  const result = syncMerged('mission/task-097', 'abc123', { configuration: resolveConfiguration(process.env),
    token: 'test-token',
    resolvePrNumber(branch, token) {
      calls.push({ type: 'resolve-pr' as const, branch, token });
      return 97;
    },
    apiCall: forgejoApiFixture((method, apiPath, token, body) => {
      calls.push({ type: 'api' as const, method, apiPath, token, body });
      if (method === 'POST' && apiPath === '/pulls/97/merge') {
        return { ok: true as const, data: { merged: true }, status: 0 };
      }

      return { ok: false as const, data: null, status: 1 };
    }),
    verifyCommit(commit, rootDir) {
      calls.push({ type: 'verify' as const, commit, rootDir });
      return { stdout: '', stderr: '', signal: null,  status: 0 };
    },
    gitPush(sourceRef, destinationRef, rootDir) {
      calls.push({ type: 'push' as const, sourceRef, destinationRef, rootDir });
      return { stdout: '', stderr: '', signal: null,  status: 0 };
    },
    gitFetch(branch, rootDir) {
      calls.push({ type: 'fetch' as const, branch, rootDir });
      return { stdout: '', stderr: '', signal: null,  status: 0 };
    },
    // task-2520 reconcileForgejoBase pre-step: benign gitRunner makes the base
    // reconciliation an 'unchanged' no-op, so only the landed-commit flow runs.
    gitRunner: () => ({ stderr: '', signal: null,  stdout: 'shared-base-sha', status: 0 }),
    gitDelete(branch, rootDir) {
      calls.push({ type: 'delete' as const, branch, rootDir });
      return { stdout: '', stderr: '', signal: null,  status: 0 };
    },
    log(message) {
      calls.push({ type: 'log' as const, message });
    }
  });

  assert.equal(result.ok, true);
  assert.equal(result.prNumber, 97);
  assert.equal(result.branchDeleted, true);
  assert.deepEqual(
    calls.filter(call => call.type === 'push').map(call => [call.sourceRef, call.destinationRef]),
    [
      ['abc123', 'refs/heads/main'],
      ['abc123', 'refs/heads/mission/task-097']
    ]
  );
  const mergeCall = calls.filter(call => call.type === 'api').find(call => call.method === 'POST');
  assert.ok(mergeCall);
  assert.deepEqual(
    mergeCall.body,
    {
      Do: 'manually-merged',
      MergeCommitID: 'abc123',
      head_commit_id: 'abc123',
      delete_branch_after_merge: true
    }
  );
});

test('syncMerged pushes the landed commit to the recorded base branch for feature-branch missions', () => {
  const calls: { type: "push"; sourceRef: string; destinationRef: string; rootDir: string | undefined; }[] = [];
  const result = syncMerged('mission/task-097', 'abc123', { configuration: resolveConfiguration(process.env),
    token: 'test-token',
    baseBranch: 'skunkworks',
    resolvePrNumber() {
      return 97;
    },
    apiCall: forgejoApiFixture((method, apiPath) => {
      if (method === 'POST' && apiPath === '/pulls/97/merge') {
        return { ok: true as const, data: { merged: true }, status: 0 };
      }
      return { ok: false as const, data: null, status: 1 };
    }),
    verifyCommit() {
      return { stdout: '', stderr: '', signal: null,  status: 0 };
    },
    gitPush(sourceRef, destinationRef, rootDir) {
      calls.push({ type: 'push' as const, sourceRef, destinationRef, rootDir });
      return { stdout: '', stderr: '', signal: null,  status: 0 };
    },
    gitFetch() {
      return { stdout: '', stderr: '', signal: null,  status: 0 };
    },
    // task-2520 reconcileForgejoBase pre-step: benign gitRunner resolves the
    // local and fetched base SHAs equal, so reconciliation is an 'unchanged'
    // no-op and this test still exercises only the landed-commit push/fetch flow.
    gitRunner: () => ({ stderr: '', signal: null,  stdout: 'shared-base-sha', status: 0 }),
    gitDelete() {
      return { stdout: '', stderr: '', signal: null,  status: 0 };
    },
    log() {}
  });

  assert.equal(result.ok, true);
  assert.deepEqual(
    calls.filter(call => call.type === 'push').map(call => [call.sourceRef, call.destinationRef]),
    [
      ['abc123', 'refs/heads/skunkworks'],
      ['abc123', 'refs/heads/mission/task-097']
    ]
  );
});

test('syncMerged continues when main push fails but review main already contains landed commit', () => {
  const calls: ({ type: "resolve-pr"; branch: string; token: string; } | { type: "api"; method: string; apiPath: string; token: string | undefined; body: unknown; } | { type: "verify"; commit: string; rootDir: string | undefined; } | { type: "push"; sourceRef: string; destinationRef: string; rootDir: string | undefined; options: PushReviewRefOptions | undefined; } | { type: "fetch"; branch: string; rootDir: string | undefined; } | { type: "contains"; commit: string; remoteRef: string | undefined; rootDir: string | undefined; } | { type: "delete"; branch: string; rootDir: string | undefined; } | { type: "log"; message: string; })[] = [];
  const result = syncMerged('mission/task-1062', 'abc123', { configuration: resolveConfiguration(process.env),
    token: 'test-token',
    resolvePrNumber(branch, token) {
      calls.push({ type: 'resolve-pr' as const, branch, token });
      return 1062;
    },
    apiCall: forgejoApiFixture((method, apiPath, token, body) => {
      calls.push({ type: 'api' as const, method, apiPath, token, body });
      if (method === 'POST' && apiPath === '/pulls/1062/merge') {
        return { ok: true as const, data: { merged: true }, status: 0 };
      }
      return { ok: false as const, data: null, status: 1 };
    }),
    verifyCommit(commit, rootDir) {
      calls.push({ type: 'verify' as const, commit, rootDir });
      return { stdout: '', stderr: '', signal: null,  status: 0 };
    },
    gitPush(sourceRef, destinationRef, rootDir, options) {
      calls.push({ type: 'push' as const, sourceRef, destinationRef, rootDir, options });
      if (destinationRef === 'refs/heads/main') {
        return { stdout: '', signal: null,
          status: 1,
          stderr: '! [rejected] abc123 -> main (non-fast-forward)'
        };
      }
      return { stdout: '', stderr: '', signal: null,  status: 0 };
    },
    gitFetch(branch, rootDir) {
      calls.push({ type: 'fetch' as const, branch, rootDir });
      return { stdout: '', stderr: '', signal: null,  status: 0 };
    },
    // task-2520 reconcileForgejoBase pre-step: benign gitRunner makes the base
    // reconciliation an 'unchanged' no-op, so only the landed-commit flow runs.
    gitRunner: () => ({ stderr: '', signal: null,  stdout: 'shared-base-sha', status: 0 }),
    gitContainsCommit(commit, remoteRef, rootDir) {
      calls.push({ type: 'contains' as const, commit, remoteRef, rootDir });
      return { stdout: '', stderr: '', signal: null,  status: 0 };
    },
    gitDelete(branch, rootDir) {
      calls.push({ type: 'delete' as const, branch, rootDir });
      return { stdout: '', stderr: '', signal: null,  status: 0 };
    },
    log(message) {
      calls.push({ type: 'log' as const, message });
    }
  });

  assert.equal(result.ok, true);
  assert.equal(result.prNumber, 1062);
  assert.deepEqual(
    calls.filter(call => call.type === 'fetch').map(call => call.branch),
    ['main', 'main', 'mission/task-1062']
  );
  assert.deepEqual(
    calls.filter(call => call.type === 'contains').map(call => [call.commit, call.remoteRef]),
    [['abc123', 'refs/remotes/review/main']]
  );
  assert.deepEqual(
    calls.filter(call => call.type === 'push').map(call => [call.sourceRef, call.destinationRef, call.options]),
    [
      ['abc123', 'refs/heads/main', { user: undefined, token: 'test-token', configuration: resolveConfiguration(process.env) }],
      ['abc123', 'refs/heads/mission/task-1062', { forceWithLease: true, user: undefined, token: 'test-token', configuration: resolveConfiguration(process.env) }]
    ]
  );
  assert.equal(calls.some(call => call.type === 'api' && call.method === 'POST'), true, 'merge API runs after main containment is verified');
});

test('syncMerged recovers from stale-info branch push rejection by fetching and retrying', () => {
  const calls: ({ type: "resolve-pr"; branch: string; token: string; } | { type: "api"; method: string; apiPath: string; token: string | undefined; body: unknown; } | { type: "verify"; commit: string; rootDir: string | undefined; } | { type: "push"; sourceRef: string; destinationRef: string; rootDir: string | undefined; options: PushReviewRefOptions | undefined; } | { type: "fetch"; branch: string; rootDir: string | undefined; } | { type: "delete"; branch: string; rootDir: string | undefined; } | { type: "log"; message: string; })[] = [];
  let branchPushAttempts = 0;
  const result = syncMerged('mission/task-1062', 'abc123', { configuration: resolveConfiguration(process.env),
    token: 'test-token',
    resolvePrNumber(branch, token) {
      calls.push({ type: 'resolve-pr' as const, branch, token });
      return 1062;
    },
    apiCall: forgejoApiFixture((method, apiPath, token, body) => {
      calls.push({ type: 'api' as const, method, apiPath, token, body });
      if (method === 'POST' && apiPath === '/pulls/1062/merge') {
        return { ok: true as const, data: { merged: true }, status: 0 };
      }
      return { ok: false as const, data: null, status: 1 };
    }),
    verifyCommit(commit, rootDir) {
      calls.push({ type: 'verify' as const, commit, rootDir });
      return { stdout: '', stderr: '', signal: null,  status: 0 };
    },
    gitPush(sourceRef, destinationRef, rootDir, options) {
      calls.push({ type: 'push' as const, sourceRef, destinationRef, rootDir, options });
      if (destinationRef === 'refs/heads/mission/task-1062') {
        branchPushAttempts++;
        if (branchPushAttempts > 1) {
          return { stdout: '', stderr: '', signal: null,  status: 0 };
        }
        return { failureReason: { version: 1, code: 'git-behind', source: 'git' }, stdout: '', signal: null,
          status: 1,
          stderr: '! [rejected] abc123 -> mission/task-1062 (stale info)'
        };
      }
      return { stdout: '', stderr: '', signal: null,  status: 0 };
    },
    gitFetch(branch, rootDir) {
      calls.push({ type: 'fetch' as const, branch, rootDir });
      return { stdout: '', stderr: '', signal: null,  status: 0 };
    },
    // task-2520 reconcileForgejoBase pre-step: benign gitRunner makes the base
    // reconciliation an 'unchanged' no-op, so only the landed-commit flow runs.
    gitRunner: () => ({ stderr: '', signal: null,  stdout: 'shared-base-sha', status: 0 }),
    gitDelete(branch, rootDir) {
      calls.push({ type: 'delete' as const, branch, rootDir });
      return { stdout: '', stderr: '', signal: null,  status: 0 };
    },
    log(message) {
      calls.push({ type: 'log' as const, message });
    }
  });

  assert.equal(result.ok, true);
  assert.deepEqual(
    calls.filter(call => call.type === 'push').map(call => [call.sourceRef, call.destinationRef, call.options]),
    [
      ['abc123', 'refs/heads/main', { user: undefined, token: 'test-token', configuration: resolveConfiguration(process.env) }],
      ['abc123', 'refs/heads/mission/task-1062', { forceWithLease: true, user: undefined, token: 'test-token', configuration: resolveConfiguration(process.env) }],
      ['abc123', 'refs/heads/mission/task-1062', { forceWithLease: true, user: undefined, token: 'test-token', configuration: resolveConfiguration(process.env) }]
    ]
  );
  assert.deepEqual(
    calls.filter(call => call.type === 'fetch').map(call => [call.branch]),
    [
      ['main'],
      ['mission/task-1062'],
      ['mission/task-1062']
    ]
  );
  assert.equal(calls.some(call => call.type === 'api' && call.method === 'POST'), true, 'merge API runs after stale-info retry succeeds');
});

test('syncMerged falls back to force push when stale-info persists after fetch retry', () => {
  const calls: ({ type: "api"; method: string; apiPath: string; } | { type: "push"; sourceRef: string; destinationRef: string; options: PushReviewRefOptions | undefined; } | { type: "fetch"; branch: string; })[] = [];
  const result = syncMerged('mission/task-1062', 'abc123', { configuration: resolveConfiguration(process.env),
    token: 'test-token',
    resolvePrNumber() {
      return 1062;
    },
    apiCall: forgejoApiFixture((method, apiPath) => {
      calls.push({ type: 'api' as const, method, apiPath });
      if (method === 'POST' && apiPath === '/pulls/1062/merge') {
        return { ok: true as const, data: { merged: true }, status: 0 };
      }
      return { ok: false as const, data: null, status: 1 };
    }),
    verifyCommit() {
      return { stdout: '', stderr: '', signal: null,  status: 0 };
    },
    gitPush(sourceRef, destinationRef, rootDir, options) {
      calls.push({ type: 'push' as const, sourceRef, destinationRef, options });
      if (destinationRef === 'refs/heads/mission/task-1062' && options && options.forceWithLease) {
        return { failureReason: { version: 1, code: 'git-behind', source: 'git' }, stdout: '', signal: null,
          status: 1,
          stderr: '! [rejected] abc123 -> mission/task-1062 (stale info)'
        };
      }
      return { stdout: '', stderr: '', signal: null,  status: 0 };
    },
    gitFetch(branch) {
      calls.push({ type: 'fetch' as const, branch });
      return { stdout: '', stderr: '', signal: null,  status: 0 };
    },
    // task-2520 reconcileForgejoBase pre-step: benign gitRunner makes the base
    // reconciliation an 'unchanged' no-op, so only the landed-commit flow runs.
    gitRunner: () => ({ stderr: '', signal: null,  stdout: 'shared-base-sha', status: 0 }),
    gitDelete() {
      return { stdout: '', stderr: '', signal: null,  status: 0 };
    },
    log() {}
  });

  assert.equal(result.ok, true);
  assert.deepEqual(
    calls.filter(call => call.type === 'push').map(call => [call.destinationRef, call.options]),
    [
      ['refs/heads/main', { user: undefined, token: 'test-token', configuration: resolveConfiguration(process.env) }],
      ['refs/heads/mission/task-1062', { forceWithLease: true, user: undefined, token: 'test-token', configuration: resolveConfiguration(process.env) }],
      ['refs/heads/mission/task-1062', { forceWithLease: true, user: undefined, token: 'test-token', configuration: resolveConfiguration(process.env) }],
      ['refs/heads/mission/task-1062', { force: true, user: undefined, token: 'test-token', configuration: resolveConfiguration(process.env) }]
    ]
  );
});

test('syncMerged does not treat unrelated stale output as stale-info branch rejection', () => {
  const calls: ({ type: "api"; method: string; apiPath: string; } | { type: "push"; sourceRef: string; destinationRef: string; options: PushReviewRefOptions | undefined; } | { type: "fetch"; branch: string; })[] = [];
  const result = syncMerged('mission/task-1062', 'abc123', { configuration: resolveConfiguration(process.env),
    token: 'test-token',
    resolvePrNumber() {
      return 1062;
    },
    apiCall: forgejoApiFixture((method, apiPath) => {
      calls.push({ type: 'api' as const, method, apiPath });
      return { ok: false as const, data: null, status: 1 };
    }),
    verifyCommit() {
      return { stdout: '', stderr: '', signal: null,  status: 0 };
    },
    gitPush(sourceRef, destinationRef, rootDir, options) {
      calls.push({ type: 'push' as const, sourceRef, destinationRef, options });
      if (destinationRef === 'refs/heads/mission/task-1062') {
        return { stdout: '', signal: null,
          status: 1,
          stderr: 'fatal: stale remote certificate cache'
        };
      }
      return { stdout: '', stderr: '', signal: null,  status: 0 };
    },
    gitFetch(branch) {
      calls.push({ type: 'fetch' as const, branch });
      return { stdout: '', stderr: '', signal: null,  status: 0 };
    },
    // task-2520 reconcileForgejoBase pre-step: benign gitRunner makes the base
    // reconciliation an 'unchanged' no-op, so only the landed-commit flow runs.
    gitRunner: () => ({ stderr: '', signal: null,  stdout: 'shared-base-sha', status: 0 }),
    gitDelete() {
      throw new Error('gitDelete should not be called when branch push fails');
    },
    log() {}
  });

  assert.equal(result.ok, false);
  assert.equal(result.error, 'push-branch-failed');
  assert.deepEqual(
    calls.filter(call => call.type === 'push').map(call => [call.destinationRef, call.options]),
    [
      ['refs/heads/main', { user: undefined, token: 'test-token', configuration: resolveConfiguration(process.env) }],
      ['refs/heads/mission/task-1062', { forceWithLease: true, user: undefined, token: 'test-token', configuration: resolveConfiguration(process.env) }]
    ]
  );
  assert.equal(calls.some(call => call.type === 'api'), false, 'merge API must not run after unrelated branch push rejection');
});

test('syncMerged uses the configured Forgejo target for Git publication and PR closeout', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forgejo-runtime-target-'));
  try {
    fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({
      product: { name: 'Test Project' },
      adapters: {
        tasks: { provider: 'backlog-md', storage: 'backlog' },
        missions: { baseDir: 'docs/missions', branchPrefix: 'mission/', primaryBranch: 'main', worktreePattern: '../<repo>-<slug>' },
        verification: { command: 'npm test' },
        review: { provider: 'forgejo', baseUrl: 'http://workflow-b.invalid:3300', remote: 'review', repo: 'magnus/workflow-b' },
        agents: { commandEnvPrefix: 'AUTONOMOUS_REVIEW_' },
      },
    }, null, 2), 'utf8');

    const runtimeConfiguration = resolveConfiguration({
      ...process.env,
      FORGEJO_URL: 'http://runtime-a.invalid:3300',
      FORGEJO_REPO: 'magnus/runtime-a'
    });
    const ok = { stdout: '', stderr: '', signal: null, status: 0 };
    const gitCalls: string[][] = [];
    mock.method(git, 'git', (args: Parameters<(typeof git)["git"]>[0]) => {
      gitCalls.push(args);
      if (args.includes('symbolic-ref')) return { signal: null, status: 1, stdout: '', stderr: '' };
      if (args.includes('rev-parse')) return { signal: null, status: 0, stdout: 'abc123\n', stderr: '' };
      if (args.includes('push') || args.includes('fetch')) return ok;
      return ok;
    });

    const apiRequests: string[] = [];
    const result = syncMerged('mission/task-2906', 'abc123', {
      configuration: runtimeConfiguration,
      token: 'test-token',
      rootDir: root,
      verifyCommit: () => ok,
      gitRunner: args => {
        if (args.includes('ls-remote')) return { ...ok, stdout: 'local-base-sha\trefs/heads/main\n' };
        if (args.includes('merge-base')) return ok;
        if (args.includes('rev-parse')) {
          return { ...ok, stdout: args.at(-1) === 'refs/heads/main^{commit}' ? 'local-base-sha\n' : 'remote-base-sha\n' };
        }
        return ok;
      },
      apiCall: forgejoApiFixture((method, apiPath, _token, _body, options) => {
        const { url, repo } = resolveForgejoSettings(options?.rootDir, options?.configuration);
        assert.equal(url, 'http://runtime-a.invalid:3300');
        assert.equal(repo, 'magnus/runtime-a');
        const request = `${method} ${apiPath}`;
        apiRequests.push(request);
        switch (request) {
          case 'GET /pulls/main/mission/task-2906':
            return { ok: true, data: { number: 1062, state: 'open' } };
          case 'POST /pulls/1062/merge':
            return { ok: false, statusCode: 409 };
          case 'GET /pulls/1062':
            return { ok: true, data: { base: { sha: 'abc123' }, head: { sha: 'abc123' } } };
          default:
            return assert.fail(`unexpected Forgejo request ${request}`);
        }
      }),
      log: () => {}
    });

    assert.equal(result.ok, true);
    assert.deepEqual(apiRequests, [
      'GET /pulls/main/mission/task-2906', 'POST /pulls/1062/merge', 'GET /pulls/1062'
    ]);
    const transfers = gitCalls.filter(args => args.includes('push') || args.includes('fetch'));
    assert.ok(transfers.length >= 5, `expected fetch/push transfers, got: ${JSON.stringify(transfers)}`);
    for (const args of transfers) {
      const verb = args.includes('push') ? 'push' : 'fetch';
      const remote = args[args.indexOf(verb) + 1] || '';
      assert.ok(remote.includes('/magnus/runtime-a.git'),
        `${verb} uses the runtime Forgejo target, got: ${remote}`);
      assert.ok(!remote.includes('workflow-b'), `workflow config repo B must not be targeted, got: ${remote}`);
    }
    assert.ok(gitCalls.some(args => args.includes('push') && args.includes('local-base-sha:refs/heads/main')),
      'reconciliation pushes the base to the runtime target');
    assert.ok(gitCalls.some(args => args.includes('push') && args.includes('abc123:refs/heads/main')),
      'landed commit publication pushes to the same runtime target');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('syncMerged fails cleanly when the landed commit does not exist locally', () => {
  const result = syncMerged('mission/task-097', 'deadbeef', { configuration: resolveConfiguration(process.env),
    token: 'test-token',
    resolvePrNumber() {
      return 97;
    },
    apiCall: forgejoApiFixture(() => {
      return { ok: false as const, data: null, status: 1 };
    }),
    verifyCommit() {
      return { stdout: '', stderr: '', signal: null,  status: 1 };
    },
    gitPush() {
      throw new Error('gitPush should not be called when commit verification fails');
    },
    gitDelete() {
      throw new Error('gitDelete should not be called when commit verification fails');
    },
    log() {}
  });

  assert.deepEqual(result, { ok: false, error: 'missing-commit' });
});

test('getPrNumber follows pagination until it finds the matching branch', () => {
  const calls: { method: string; apiPath: string; token: string | undefined; }[] = [];
  const prNumber = getPrNumber('mission/task-097', 'test-token', { configuration: resolveConfiguration(process.env),
    apiCall: forgejoApiFixture((method, apiPath, token) => {
      calls.push({ method, apiPath, token });
      if (apiPath.includes('state=open')) {
        return { ok: true as const, data: [], status: 0 };
      }
      if (apiPath.includes('state=all') && apiPath.includes('page=1')) {
        return {
          ok: true as const,
          data: Array.from({ length: 50 }, (_, index) => ({
            number: index + 1,
            head: { ref: `mission/task-${index}`, label: `magnus:mission/task-${index}` }
          })),
          status: 0
        };
      }
      if (apiPath.includes('state=all') && apiPath.includes('page=2')) {
        return {
          ok: true as const,
          data: [
            {
              number: 97,
              head: { ref: 'mission/task-097', label: 'magnus:mission/task-097' }
            }
          ],
          status: 0
        };
      }
      return { ok: true as const, data: [], status: 0 };
    })
  });

  assert.equal(prNumber, 97);
});

test('getPrAuthor returns the PR author login from GET /pulls/{n}', () => {
  const author = getPrAuthor('mission/task-1255', 'test-token', {
    resolvePrNumber: () => 214,
    apiCall: forgejoApiFixture((method, apiPath) => {
      assert.equal(method, 'GET');
      assert.equal(apiPath, '/pulls/214');
      return { ok: true as const, status: 0, statusCode: 200, data: { user: { login: 'custom' } } };
    })
  });
  assert.equal(author, 'custom');
});

test('getPrAuthor degrades to null when the PR cannot be resolved', () => {
  const author = getPrAuthor('mission/task-1255', 'test-token', {
    resolvePrNumber: () => null,
    apiCall: forgejoApiFixture(() => {
      throw new Error('apiCall should not be invoked when PR is unresolved');
    })
  });
  assert.equal(author, null);
});

test('getPrAuthor degrades to null when the PR detail API fails or lacks a user', () => {
  const failAuthor = getPrAuthor('mission/task-1255', 'test-token', {
    resolvePrNumber: () => 214,
    apiCall: forgejoApiFixture(() => ({ ok: false as const, status: 0, statusCode: 500, data: null }))
  });
  assert.equal(failAuthor, null);

  const noUserAuthor = getPrAuthor('mission/task-1255', 'test-token', {
    resolvePrNumber: () => 214,
    apiCall: forgejoApiFixture(() => ({ ok: true as const, status: 0, statusCode: 200, data: {} }))
  });
  assert.equal(noUserAuthor, null);
});

test('getLatestReviewDecision returns the latest formal review state for the branch PR', () => {
  const previousUser = process.env.FORGEJO_USER;
  process.env.FORGEJO_USER = 'human';
  try {
    const decision = getLatestReviewDecision('mission/task-097', { configuration: resolveConfiguration(process.env),
      token: 'test-token',
      apiCall: forgejoApiFixture((method, apiPath, token) => {
        if (apiPath.includes('/pulls?state=')) {
          return {
            ok: true as const,
            data: [
              {
                number: 97,
                head: { ref: 'mission/task-097', label: 'magnus:mission/task-097' }
              }
            ],
            status: 0
          };
        }
        if (apiPath === '/pulls/97/reviews') {
          return {
            ok: true as const,
            data: [
              { state: 'REQUEST_CHANGES', submitted_at: '2026-04-12T10:00:00Z', user: { login: 'codex' } },
              { state: 'APPROVED', submitted_at: '2026-04-12T11:00:00Z', user: { login: 'human' } }
            ],
            status: 0
          };
        }
        return { ok: false as const, data: null, status: 1 };
      })
    });

    assert.deepEqual(decision, {
      approvalHolders: ['human'],
      ok: true,
      prNumber: 97,
      reviewState: 'APPROVED',
      defaultUserApproved: true,
      defaultUserApprovedAt: '2026-04-12T11:00:00Z'
    });
  } finally {
    process.env.FORGEJO_USER = previousUser;
  }
});

test('getLatestReviewDecision rejects an older default-user approval after a later change request', () => {
  const previousUser = process.env.FORGEJO_USER;
  process.env.FORGEJO_USER = 'human';
  try {
    const decision = getLatestReviewDecision('mission/task-097', { configuration: resolveConfiguration(process.env),
      token: 'test-token',
      apiCall: forgejoApiFixture((method, apiPath, token) => {
        if (apiPath.includes('/pulls?state=')) {
          return {
            ok: true as const,
            data: [
              {
                number: 97,
                head: { ref: 'mission/task-097', label: 'magnus:mission/task-097' }
              }
            ],
            status: 0
          };
        }
        if (apiPath === '/pulls/97/reviews') {
          return {
            ok: true as const,
            data: [
              { state: 'APPROVED', submitted_at: '2026-04-12T10:00:00Z', user: { login: 'human' } },
              { state: 'REQUEST_CHANGES', submitted_at: '2026-04-12T11:00:00Z', user: { login: 'codex' } }
            ],
            status: 0
          };
        }
        return { ok: false as const, data: null, status: 1 };
      })
    });

    assert.deepEqual(decision, {
      approvalHolders: ['human'],
      ok: true,
      prNumber: 97,
      reviewState: 'REQUEST_CHANGES',
      defaultUserApproved: false
    });
  } finally {
    process.env.FORGEJO_USER = previousUser;
  }
});

test('getLatestReviewDecision returns defaultUserApproved false when default user did not approve', () => {
  const previousUser = process.env.FORGEJO_USER;
  process.env.FORGEJO_USER = 'human';
  try {
    const decision = getLatestReviewDecision('mission/task-097', { configuration: resolveConfiguration(process.env),
      token: 'test-token',
      apiCall: forgejoApiFixture((method, apiPath, token) => {
        if (apiPath.includes('/pulls?state=')) {
          return {
            ok: true as const,
            data: [
              {
                number: 97,
                head: { ref: 'mission/task-097', label: 'magnus:mission/task-097' }
              }
            ],
            status: 0
          };
        }
        if (apiPath === '/pulls/97/reviews') {
          return {
            ok: true as const,
            data: [
              { state: 'APPROVED', submitted_at: '2026-04-12T10:00:00Z', user: { login: 'codex' } },
              { state: 'REQUEST_CHANGES', submitted_at: '2026-04-12T11:00:00Z', user: { login: 'gemini' } }
            ],
            status: 0
          };
        }
        return { ok: false as const, data: null, status: 1 };
      })
    });

    assert.deepEqual(decision, {
      approvalHolders: ['codex'],
      ok: true,
      prNumber: 97,
      reviewState: 'REQUEST_CHANGES',
      defaultUserApproved: false
    });
  } finally {
    process.env.FORGEJO_USER = previousUser;
  }
});

// TASK-2379 review round 1 (F2): a default-user approval later superseded by
// the SAME user's REQUEST_CHANGES is a retracted approval. It must not be
// reported as a standing override, because recovery would otherwise persist
// it as an authoritative ReviewerDecision(approved).
test('getLatestReviewDecision ignores a default-user approval superseded by the same user\'s later REQUEST_CHANGES', () => {
  const previousUser = process.env.FORGEJO_USER;
  process.env.FORGEJO_USER = 'human';
  try {
    const decision = getLatestReviewDecision('mission/task-097', { configuration: resolveConfiguration(process.env),
      token: 'test-token',
      apiCall: forgejoApiFixture((method, apiPath, token) => {
        if (apiPath.includes('/pulls?state=')) {
          return {
            ok: true as const,
            data: [
              {
                number: 97,
                head: { ref: 'mission/task-097', label: 'magnus:mission/task-097' }
              }
            ],
            status: 0
          };
        }
        if (apiPath === '/pulls/97/reviews') {
          return {
            ok: true as const,
            data: [
              { state: 'APPROVED', submitted_at: '2026-04-12T10:00:00Z', user: { login: 'human' } },
              { state: 'REQUEST_CHANGES', submitted_at: '2026-04-12T11:00:00Z', user: { login: 'human' } }
            ],
            status: 0
          };
        }
        return { ok: false as const, data: null, status: 1 };
      })
    });

    assert.deepEqual(decision, {
      approvalHolders: [],
      ok: true,
      prNumber: 97,
      reviewState: 'REQUEST_CHANGES',
      defaultUserApproved: false
    });
  } finally {
    process.env.FORGEJO_USER = previousUser;
  }
});

test('syncMerged treats 409 Conflict as success if commits match (already merged)', () => {
  const calls: ({ type: "api"; method: string; apiPath: string; token: string | undefined; body: unknown; } | { type: "log"; message: string; })[] = [];
  const result = syncMerged('mission/task-101', 'abc123', { configuration: resolveConfiguration(process.env),
    token: 'test-token',
    resolvePrNumber(branch, token) {
      return 101;
    },
    apiCall: forgejoApiFixture((method, apiPath, token, body) => {
      calls.push({ type: 'api' as const, method, apiPath, token, body });
      if (method === 'POST' && apiPath === '/pulls/101/merge') {
        return { ok: false as const, data: { message: 'base and head are the same' }, status: 0, statusCode: 409 };
      }
      if (method === 'GET' && apiPath === '/pulls/101') {
        return { ok: true as const, data: { base: { sha: 'abc123' }, head: { sha: 'abc123' } }, status: 0 };
      }
      return { ok: false as const, data: null, status: 1 };
    }),
    // task-2545: benign gitRunner makes reconcileForgejoBase an 'unchanged'
    // no-op so no real checkout is touched (clean runner has no review remote).
    gitRunner: () => ({ stderr: '', signal: null,  stdout: 'shared-base-sha', status: 0 }),
    verifyCommit(commit, rootDir) {
      return { stdout: '', stderr: '', signal: null,  status: 0 };
    },
    gitFetch() {
      return { stdout: '', stderr: '', signal: null,  status: 0 };
    },
    gitPush(sourceRef, destinationRef, rootDir) {
      return { stdout: '', stderr: '', signal: null,  status: 0 };
    },
    gitDelete(branch, rootDir) {
      return { stdout: '', stderr: '', signal: null,  status: 0 };
    },
    log(message) {
      calls.push({ type: 'log' as const, message });
    }
  });

  assert.equal(result.ok, true, 'Should be ok even with 409 if head/base match abc123');
  assert.equal(result.prNumber, 101);
  assert.ok(calls.some(c => c.type === 'log' && c.message.includes('confirmed head/base match')), 'Should log confirmation of head/base match');
});

test('syncMerged treats 405 Method Not Allowed as success if commits match (already merged)', () => {
  const calls: ({ type: "api"; method: string; apiPath: string; token: string | undefined; body: unknown; } | { type: "log"; message: string; })[] = [];
  const result = syncMerged('mission/task-101', 'abc123', { configuration: resolveConfiguration(process.env),
    token: 'test-token',
    resolvePrNumber(branch, token) {
      return 101;
    },
    apiCall: forgejoApiFixture((method, apiPath, token, body) => {
      calls.push({ type: 'api' as const, method, apiPath, token, body });
      if (method === 'POST' && apiPath === '/pulls/101/merge') {
        return { ok: false as const, data: { message: 'Method Not Allowed' }, status: 0, statusCode: 405 };
      }
      if (method === 'GET' && apiPath === '/pulls/101') {
        return { ok: true as const, data: { base: { sha: 'abc123' }, head: { sha: 'abc123' } }, status: 0 };
      }
      return { ok: false as const, data: null, status: 1 };
    }),
    // task-2545: benign gitRunner makes reconcileForgejoBase an 'unchanged'
    // no-op so no real checkout is touched (clean runner has no review remote).
    gitRunner: () => ({ stderr: '', signal: null,  stdout: 'shared-base-sha', status: 0 }),
    verifyCommit(commit, rootDir) {
      return { stdout: '', stderr: '', signal: null,  status: 0 };
    },
    gitFetch() {
      return { stdout: '', stderr: '', signal: null,  status: 0 };
    },
    gitPush(sourceRef, destinationRef, rootDir) {
      return { stdout: '', stderr: '', signal: null,  status: 0 };
    },
    gitDelete(branch, rootDir) {
      return { stdout: '', stderr: '', signal: null,  status: 0 };
    },
    log(message) {
      calls.push({ type: 'log' as const, message });
    }
  });

  assert.equal(result.ok, true, 'Should be ok even with 405 if head/base match abc123');
  assert.equal(result.prNumber, 101);
  assert.ok(calls.some(c => c.type === 'log' && c.message.includes('Method Not Allowed')), 'Should log 405 verification');
});

test('syncMerged fails on 409 Conflict if commits do NOT match', () => {
  const result = syncMerged('mission/task-101', 'abc123', { configuration: resolveConfiguration(process.env),
    token: 'test-token',
    resolvePrNumber(branch, token) {
      return 101;
    },
    apiCall: forgejoApiFixture((method, apiPath, token, body) => {
      if (method === 'POST' && apiPath === '/pulls/101/merge') {
        return { ok: false as const, data: { message: 'Conflict' }, status: 0, statusCode: 409 };
      }
      if (method === 'GET' && apiPath === '/pulls/101') {
        return { ok: true as const, data: { base: { sha: 'some-other-sha' }, head: { sha: 'abc123' } }, status: 0 };
      }
      return { ok: false as const, data: null, status: 1 };
    }),
    // task-2545: benign gitRunner makes reconcileForgejoBase an 'unchanged'
    // no-op so no real checkout is touched (clean runner has no review remote).
    gitRunner: () => ({ stderr: '', signal: null,  stdout: 'shared-base-sha', status: 0 }),
    verifyCommit(commit, rootDir) {
      return { stdout: '', stderr: '', signal: null,  status: 0 };
    },
    gitFetch() {
      return { stdout: '', stderr: '', signal: null,  status: 0 };
    },
    gitPush(sourceRef, destinationRef, rootDir) {
      return { stdout: '', stderr: '', signal: null,  status: 0 };
    },
    gitDelete(branch, rootDir) {
      return { stdout: '', stderr: '', signal: null,  status: 0 };
    },
    log(message) {}
  });

  assert.equal(result.ok, false, 'Should NOT be ok if SHAs do not match');
  assert.equal(result.error, 'merge-conflict-sha-mismatch');
  assert.equal(result.baseSha, 'some-other-sha');
});

test('forgejoAvailable returns true when Forgejo is reachable', async () => {
  const req = Object.assign(new EventEmitter(), {
    destroy: mock.fn<() => void>(),
    end: mock.fn<() => void>(),
    _onResponse: (_response: { statusCode?: number }): void => { throw new Error('response callback was not installed'); },
  });
  req.end = mock.fn(() => {
    process.nextTick(() => req._onResponse({ statusCode: 200 }));
  });

  const result = await forgejoAvailable('http://localhost:3300', { configuration: resolveConfiguration(process.env),
    request(url, options, onResponse) {
      assert.equal(String(url), 'http://localhost:3300/');
      assert.equal(options.method, 'GET');
      req._onResponse = onResponse;
      return req;
    }
  });

  assert.strictEqual(result, true, 'Forgejo should be reachable');
  assert.equal(req.end.mock.callCount(), 1);
  assert.equal(req.destroy.mock.callCount(), 1);
});

test('forgejoAvailable returns false when Forgejo is unreachable', async () => {
  const req = Object.assign(new EventEmitter(), {
    destroy: mock.fn<() => void>(),
    end: mock.fn<() => void>(),
    _onResponse: (_response: { statusCode?: number }): void => { throw new Error('response callback was not installed'); },
  });
  req.end = mock.fn(() => {
    process.nextTick(() => req.emit('error', new Error('ECONNREFUSED')));
  });

  const result = await forgejoAvailable('http://127.0.0.1:3301', { configuration: resolveConfiguration(process.env),
    request(url, options, onResponse) {
      assert.equal(String(url), 'http://127.0.0.1:3301/');
      assert.equal(options.timeout, 5000);
      req._onResponse = onResponse;
      return req;
    }
  });

  assert.strictEqual(result, false, 'Forgejo should be unreachable');
  assert.equal(req.end.mock.callCount(), 1);
});

test('postReview includes commit_id', () => {
  const calls: { method: string; apiPath: string; body: unknown; }[] = [];
  const apiCall = mock.fn(forgejoApiFixture((method, apiPath, token, body) => {
    calls.push({ method, apiPath, body });
    if (method === 'GET' && apiPath === '/pulls/123') {
      return { ok: true as const, data: { head: { sha: 'head-sha-456' } } };
    }
    if (method === 'GET' && apiPath.includes('/pulls?state=')) {
      return { ok: true as const, data: [{ number: 123, head: { ref: 'mission/task-001' } }] };
    }
    return { ok: true as const };
  }));

  postReview('mission/task-001', 'fake-token', 'approve', 'LGTM', { configuration: resolveConfiguration(process.env), apiCall });

  const postCall = calls.find(c => c.method === 'POST');
  assert.ok(postCall, 'Should have made a POST call');
  assert.ok(postCall.body && typeof postCall.body === 'object' && 'commit_id' in postCall.body);
  assert.equal(postCall.body.commit_id, 'head-sha-456');
});

test('postReview refuses a covered revision when the PR head read is failed or partial (PX-0120 F20)', () => {
  // The covered-revision list is strict: a failed or partial head read
  // collapses to null, and the guard refuses instead of posting an
  // unconstrained review that a drifted real head could accept.
  for (const [label, headResponse] of [
    ['failed read', { ok: false, data: null, status: 500, statusCode: 500, stderr: 'boom', error: 'api-failed' }],
    ['partial read', { ok: true, data: { head: { ref: 'mission/px-0120' } } }],
  ] as const) {
    const posts: unknown[] = [];
    const result = postReview('mission/px-0120', 'fake-token', 'approve', 'Operator approval', {
      configuration: resolveConfiguration(process.env), expectedRevisions: ['governed'], resolvePrNumber: () => 7,
      apiCall: forgejoApiFixture((method, apiPath) => {
        if (method === 'GET') {
          assert.equal(apiPath, '/pulls/7');
          return headResponse;
        }
        assert.equal(method, 'POST');
        assert.equal(apiPath, '/pulls/7/reviews');
        posts.push(method);
        return { ok: true };
      }),
    });
    assert.equal(result.ok, false, label);
    assert.equal(result.error, 'revision-drift', label);
    assert.deepEqual(posts, [], `${label} posts nothing`);
  }
});

test('classifier publication uses its own identity and rejects a different PR revision (TASK-2658)', () => {
  for (const head of ['candidate', 'drifted']) {
    const posts: unknown[] = [];
    const apiCall = forgejoApiFixture((method, apiPath, token, body, options) => {
      assert.equal(token, 'jev-token');
      assert.ok(options != null);
      assert.equal(options.rootDir, '/classifier-worktree');
      if (method === 'POST') { posts.push(body); }
      return { ok: true as const, data: { head: { sha: head } } };
    });
    const result = postReview('mission/task-2658', 'jev-token', 'approve', 'Scope F1', { configuration: resolveConfiguration(process.env),
      apiCall, rootDir: '/classifier-worktree', forgejoUser: 'jev', expectedRevision: 'candidate',
      resolvePrNumber: (_branch, _token, options) => { assert.equal(options.forgejoUser, 'jev'); return 1; },
    });
    assert.equal(result.ok, head === 'candidate');
    assert.equal(posts.length, head === 'candidate' ? 1 : 0);
    if (posts.length) {
      const posted = posts[0];
      assert.ok(posted && typeof posted === 'object' && 'commit_id' in posted);
      assert.equal(posted.commit_id, 'candidate');
    }
  }
});

test('integration approval posts only on a covered PR head (px-0095.10)', () => {
  const expectedRevisions = ['reviewed', 'tested-candidate'];
  for (const [head, expectedPosts] of [
    ['reviewed', [{ body: 'Operator approval', event: 'APPROVED', commit_id: 'reviewed' }]],
    ['tested-candidate', [{ body: 'Operator approval', event: 'APPROVED', commit_id: 'tested-candidate' }]],
    ['unrelated', []],
  ] as const) {
    const posts: unknown[] = [];
    const result = postReview('mission/px-0095.10', 'fake-token', 'approve', 'Operator approval', {
      configuration: resolveConfiguration(process.env), expectedRevisions, resolvePrNumber: () => 7,
      apiCall: forgejoApiFixture((method, apiPath, _token, body) => {
        if (method === 'GET') {
          assert.equal(apiPath, '/pulls/7');
          return { ok: true, data: { head: { sha: head } } };
        }
        assert.equal(method, 'POST');
        assert.equal(apiPath, '/pulls/7/reviews');
        posts.push(body);
        return { ok: true };
      }),
    });
    assert.deepEqual(posts, expectedPosts, head);
    if (expectedPosts.length === 0) {
      assert.equal(result.ok, false);
      assert.equal(result.error, 'revision-drift');
    } else {
      assert.equal(result.ok, true, head);
    }
  }
});

test('postComment resolves PR via default token fallback while posting as codex', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'forgejo-default-token-fallback-comment-'));
  const previousHome = process.env.FORGEJO_HOME;
  const previousUser = process.env.FORGEJO_USER;
  process.env.FORGEJO_HOME = tmpRoot;
  process.env.FORGEJO_USER = 'codex';
  fs.writeFileSync(path.join(tmpRoot, 'token'), 'default-token\n', 'utf8');

  try {
    const calls: { method: string; apiPath: string; token: string | undefined; body: unknown; }[] = [];
    const result = postComment('mission/task-111', 'codex-token', 'review comment', { configuration: resolveConfiguration(process.env),
      apiCall: forgejoApiFixture((method, apiPath, token, body) => {
        calls.push({ method, apiPath, token, body });
        if (method === 'GET' && apiPath.includes('/pulls?state=open')) {
          if (token === 'codex-token') return { ok: true as const, data: [], status: 0 };
          if (token === 'default-token') return { ok: true as const, data: [{ number: 39, head: { ref: 'mission/task-111' } }], status: 0 };
        }
        return { ok: true as const, data: { ok: true }, status: 0 };
      })
    });

    assert.equal(result.ok, true);
    assert.ok(calls.some(call => call.method === 'GET' && call.token === 'default-token'));
    assert.ok(calls.some(call => call.method === 'POST' && call.apiPath === '/issues/39/comments' && call.token === 'codex-token'));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    if (previousUser === undefined) delete process.env.FORGEJO_USER;
    else process.env.FORGEJO_USER = previousUser;
    if (previousHome === undefined) delete process.env.FORGEJO_HOME;
    else process.env.FORGEJO_HOME = previousHome;
  }
});

test('postReview resolves PR via default token fallback while posting as codex', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'forgejo-default-token-fallback-review-'));
  const previousHome = process.env.FORGEJO_HOME;
  const previousUser = process.env.FORGEJO_USER;
  process.env.FORGEJO_HOME = tmpRoot;
  process.env.FORGEJO_USER = 'codex';
  fs.writeFileSync(path.join(tmpRoot, 'token'), 'default-token\n', 'utf8');

  try {
    const calls: { method: string; apiPath: string; token: string | undefined; body: unknown; }[] = [];
    const result = postReview('mission/task-111', 'codex-token', 'request-changes', 'needs fixes', { configuration: resolveConfiguration(process.env),
      apiCall: forgejoApiFixture((method, apiPath, token, body) => {
        calls.push({ method, apiPath, token, body });
        if (method === 'GET' && apiPath.includes('/pulls?state=open')) {
          if (token === 'codex-token') return { ok: true as const, data: [], status: 0 };
          if (token === 'default-token') return { ok: true as const, data: [{ number: 39, head: { ref: 'mission/task-111' } }], status: 0 };
        }
        if (method === 'GET' && apiPath === '/pulls/39') {
          return { ok: true as const, data: { head: { sha: 'review-head-sha' } }, status: 0 };
        }
        return { ok: true as const, data: { ok: true }, status: 0 };
      })
    });

    assert.equal(result.ok, true);
    assert.ok(calls.some(call => call.method === 'GET' && call.token === 'default-token'));
    const postCall = calls.find(call => call.method === 'POST' && call.apiPath === '/pulls/39/reviews');
    assert.ok(postCall);
    assert.equal(postCall.token, 'codex-token');
    assert.ok(postCall.body && typeof postCall.body === 'object' && 'commit_id' in postCall.body);
    assert.equal(postCall.body.commit_id, 'review-head-sha');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    if (previousUser === undefined) delete process.env.FORGEJO_USER;
    else process.env.FORGEJO_USER = previousUser;
    if (previousHome === undefined) delete process.env.FORGEJO_HOME;
    else process.env.FORGEJO_HOME = previousHome;
  }
});

test('FORGEJO_USER defaults to human', () => {
  const oldUser = process.env.FORGEJO_USER;
  const oldToken = process.env.FORGEJO_TOKEN;
  delete process.env.FORGEJO_USER;
  process.env.FORGEJO_TOKEN = 'fake-token';
  try {
    const apiCall = forgejoApiFixture((method, apiPath, token, body) => {
      if (apiPath.includes('/pulls?state=')) {
        return { ok: true as const, data: [{ number: 1, head: { ref: 'mission/task-001' } }] };
      }
      return { ok: true as const, data: { number: 1, title: 'test', state: 'open', html_url: 'http://test' } };
    });
    const pr = getPrStatus('mission/task-001', '/tmp', { configuration: resolveConfiguration(process.env), apiCall });
    assert.ok(pr.exists);
  } finally {
    if (oldUser === undefined) delete process.env.FORGEJO_USER; else process.env.FORGEJO_USER = oldUser;
    if (oldToken === undefined) delete process.env.FORGEJO_TOKEN; else process.env.FORGEJO_TOKEN = oldToken;
  }
});

test('getPrNumber fallback uses task implementer resolved from slug via findTaskFile', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'forgejo-slug-fallback-'));
  const previousHome = process.env.FORGEJO_HOME;
  const previousUser = process.env.FORGEJO_USER;
  delete process.env.FORGEJO_USER;
  process.env.FORGEJO_HOME = tmpRoot;

  // Token for codex user (the implementer)
  fs.mkdirSync(path.join(tmpRoot, 'tokens'), { recursive: true });
  fs.writeFileSync(path.join(tmpRoot, 'tokens', 'codex'), 'codex-token\n', 'utf8');

  // Create a test task file in the worktree's backlog/tasks/ so findTaskFile can locate it
  // Use task-999 to avoid conflicts with existing task files
  const worktreeTasksDir = path.join(process.cwd(), 'backlog', 'tasks');
  fs.mkdirSync(worktreeTasksDir, { recursive: true });
  const taskFile = path.join(worktreeTasksDir, 'task-999 - test task.md');
  fs.writeFileSync(taskFile, `---
id: TASK-999
title: test
status: active
assignee: [codex]
---
`);

  try {
    // Current user (magnus) has no matching PR — both open and all return empty
    // Implementer (codex) has the matching PR
    const calls: { method: string; apiPath: string; token: string | undefined; }[] = [];
    const prNumber = getPrNumber('mission/task-999', 'magnus-token', { configuration: resolveConfiguration(process.env),
      apiCall: forgejoApiFixture((method, apiPath, token) => {
        calls.push({ method, apiPath, token });
        if (apiPath.includes('state=open')) {
          return { ok: true as const, data: [] };
        }
        if (apiPath.includes('state=all')) {
          // magnus-token lookup finds nothing
          if (token === 'magnus-token') {
            return { ok: true as const, data: [] };
          }
          // codex-token lookup finds the PR
          return { ok: true as const, data: [{ number: 999, head: { ref: 'mission/task-999' } }] };
        }
        return { ok: true as const, data: [] };
      }),
      slug: 'task-999'
    });

    assert.equal(prNumber, 999, 'Should find PR via codex fallback token');
    // Verify the fallback used the codex token, not magnus-token
    const fallbackCalls = calls.filter(c => c.token !== 'magnus-token');
    assert.ok(fallbackCalls.length > 0, 'Should have tried the implementer fallback token');
    assert.ok(fallbackCalls.some(c => c.token === 'codex-token'), 'Fallback should use codex token');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.rmSync(taskFile, { force: true });
    if (previousUser === undefined) delete process.env.FORGEJO_USER;
    else process.env.FORGEJO_USER = previousUser;
    if (previousHome === undefined) delete process.env.FORGEJO_HOME;
    else process.env.FORGEJO_HOME = previousHome;
  }
});

test('getPrNumber API failure returns structured error with _apiError and _notFound', () => {
  const result = getPrNumber('mission/task-100', 'fake-token', { configuration: resolveConfiguration(process.env),
    apiCall: forgejoApiFixture((method, apiPath) => {
      if (apiPath.includes('state=open') || apiPath.includes('state=all')) {
        return { ok: false as const, data: null, status: 7, error: 'connection refused' };
      }
      return { ok: false as const, data: null };
    }),
    slug: 'task-100',
    reportNotFound: true
  });

  assert.ok(result && typeof result === 'object', 'Should return structured error object');
  assert.ok(result._apiError, 'Should include _apiError');
  assert.equal(result._apiError.status, 7);
  assert.equal(result._notFound, true);
});

test('getPrStatus retains the transport diagnostic when API returns status 7', () => {
  const apiCall = mock.fn(forgejoApiFixture((method, apiPath) => {
    if (apiPath.includes('/pulls?state=')) {
      return { ok: false as const, data: null, status: 7, error: 'connection refused' };
    }
    return { ok: false as const, data: null };
  }));

  const pr = getPrStatus('mission/task-100', '/tmp', { configuration: resolveConfiguration(process.env),
    token: 'fake-token',
    apiCall
  });

  assert.equal(pr.exists, false);
  assert.equal(pr.error, 'api-failed');
  assert.match(pr.raw, /connection refused/);
  assert.doesNotMatch(pr.raw, /Codex runtime/i);
});

test('getPrNumber propagates API error from first token to fallback token lookup', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'forgejo-api-error-'));
  const previousHome = process.env.FORGEJO_HOME;
  const previousUser = process.env.FORGEJO_USER;
  delete process.env.FORGEJO_USER;
  process.env.FORGEJO_HOME = tmpRoot;

  // Token for codex user (the implementer)
  fs.mkdirSync(path.join(tmpRoot, 'tokens'), { recursive: true });
  fs.writeFileSync(path.join(tmpRoot, 'tokens', 'codex'), 'codex-token\n', 'utf8');

  // Create a test task file so findTaskFile can locate the implementer
  // Use a unique slug that won't conflict with existing tasks
  const worktreeTasksDir = path.join(process.cwd(), 'backlog', 'tasks');
  fs.mkdirSync(worktreeTasksDir, { recursive: true });
  const taskFile = path.join(worktreeTasksDir, 'task-1100 - api error test.md');
  fs.writeFileSync(taskFile, `---
id: TASK-1100
title: test
status: active
assignee: [codex]
---
`);

  try {
    const prNumber = getPrNumber('mission/task-1100', 'magnus-token', { configuration: resolveConfiguration(process.env),
      apiCall: forgejoApiFixture((method, apiPath, token) => {
        if (apiPath.includes('state=open')) {
          return { ok: false as const, data: null, status: 7, error: 'connection refused' };
        }
        if (apiPath.includes('state=all')) {
          if (token === 'magnus-token') {
            return { ok: false as const, data: null, status: 7, error: 'connection refused' };
          }
          return { ok: true as const, data: [{ number: 1100, head: { ref: 'mission/task-1100' } }] };
        }
        return { ok: false as const, data: null };
      }),
      slug: 'task-1100',
      reportNotFound: true
    });

    // Should fall through to implementer fallback and find the PR there
    assert.equal(prNumber, 1100);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.rmSync(taskFile, { force: true });
    if (previousUser === undefined) delete process.env.FORGEJO_USER;
    else process.env.FORGEJO_USER = previousUser;
    if (previousHome === undefined) delete process.env.FORGEJO_HOME;
    else process.env.FORGEJO_HOME = previousHome;
  }
});

test('getLatestReviewDecision returns api-failed when getPrNumber returns _apiError', () => {
  const apiCall = mock.fn(forgejoApiFixture((method, apiPath) => {
    if (apiPath.includes('/pulls?state=')) {
      return { ok: false as const, data: null, status: 7, error: 'connection refused' };
    }
    return { ok: false as const, data: null };
  }));

  const result = getLatestReviewDecision('mission/task-200', { configuration: resolveConfiguration(process.env),
    forgejoUser: 'custom',
    token: 'fake-token',
    apiCall
  });

  assert.equal(result.ok, false);
  assert.equal(result.error, 'api-failed');
  assert.equal(result.reviewState, null);
  assert.ok(result.raw != null);
  assert.match(result.raw, /failed to resolve PR/);
  assert.ok(result.raw != null);
  assert.match(result.raw, /connection refused/);
  assert.doesNotMatch(result.raw, /Codex runtime/i);
});

test('postComment returns api-failed when getPrNumber returns _apiError', () => {
  const apiCall = mock.fn(forgejoApiFixture((method, apiPath) => {
    if (apiPath.includes('/pulls?state=')) {
      return { ok: false as const, data: null, status: 7, error: 'connection refused' };
    }
    return { ok: false as const, data: null };
  }));

  const result = postComment('mission/task-201', 'fake-token', 'review comment', { configuration: resolveConfiguration(process.env), apiCall });

  assert.equal(result.ok, false);
  assert.equal(result.error, 'api-failed');
  assert.ok(result.raw != null);
  assert.match(result.raw, /failed to resolve PR/);
});

test('postReview returns api-failed when getPrNumber returns _apiError', () => {
  const apiCall = mock.fn(forgejoApiFixture((method, apiPath) => {
    if (apiPath.includes('/pulls?state=')) {
      return { ok: false as const, data: null, status: 7, error: 'connection refused' };
    }
    return { ok: false as const, data: null };
  }));

  const result = postReview('mission/task-202', 'fake-token', 'approve', 'looks good', { configuration: resolveConfiguration(process.env), apiCall });

  assert.equal(result.ok, false);
  assert.equal(result.error, 'api-failed');
  assert.ok(result.raw != null);
  assert.match(result.raw, /failed to resolve PR/);
});

test('getComments returns null when getPrNumber returns _apiError', async () => {
  const apiCall = mock.fn(forgejoApiFixture((method, apiPath) => {
    if (apiPath.includes('/pulls?state=')) {
      return { ok: false as const, data: null, status: 7, error: 'connection refused' };
    }
    return { ok: false as const, data: null };
  }));

  const result = await getComments('mission/task-203', 'fake-token', { configuration: resolveConfiguration(process.env), apiCall });

  assert.equal(result, null);
});

test('createPr normalizes changed remote lease facts before retrying (TASK-2829)', (t) => {
  const branch = 'mission/task-1089';
  const user = 'gemini';
  const token = 'fake-token';
  const rootDir = '/tmp/fake-root';

  let pushAttempts = 0;
  let fetchCalled = false;
  let revParseAttempts = 0;
  const leaseArgs: string[] = [];

  mock.method(git, 'git', (args: Parameters<(typeof git)["git"]>[0]) => {
    if (args.includes('branch') && args.includes('--list')) return { signal: null, stderr: '',  status: 0, stdout: 'main\n' };
    if (args.includes('rev-parse') && args.at(-1) === 'refs/heads/main^{commit}') return { signal: null, stderr: '', status: 0, stdout: 'main-sha\n' };
    if (args.includes('rev-parse') && args.at(-1) === 'refs/remotes/review/main') return { signal: null, stderr: '', status: 0, stdout: 'main-sha\n' };
    if (args.includes('ls-remote')) {
      assert.ok(args.includes(`refs/heads/${branch}`));
      return { signal: null, status: 0, stdout: `newsha\trefs/heads/${branch}\n`, stderr: '' };
    }
    if (args.includes('fetch')) {
      if (args.some(a => typeof a === 'string' && a.includes(`+refs/heads/${branch}:`))) fetchCalled = true;
      return { signal: null, stderr: '',  status: 0, stdout: '' };
    }
    if (args.includes('rev-parse') && args.includes(`refs/remotes/review/${branch}^{commit}`)) {
      revParseAttempts++;
      return { signal: null,  status: 0, stdout: `${revParseAttempts === 1 ? 'oldsha' : 'newsha'}\n`, stderr: '' };
    }
    if (args.includes('push') && args[args.length - 1] === branch) {
      pushAttempts++;
      const lease = args.find(arg => arg.startsWith('--force-with-lease='));
      assert.ok(lease);
      leaseArgs.push(lease);
      if (pushAttempts === 1) {
        return { signal: null, stdout: '', status: 1, stderr: 'opaque translated rejection' };
      }
      return { signal: null, stderr: '',  status: 0, stdout: '' };
    }
    return { signal: null, stderr: '',  status: 0, stdout: '' };
  });

  const apiCall = mock.fn(forgejoApiFixture((method, apiPath) => {
    if (method === 'GET' && apiPath.includes('/pulls?state=open')) return { ok: true as const, data: [] };
    if (method === 'GET' && apiPath.includes('/pulls?state=all')) return { ok: true as const, data: [] };
    if (method === 'POST' && apiPath === '/pulls') {
      return { ok: true as const, data: { html_url: 'http://pr/1089', number: 1089 } };
    }
    return { ok: false as const };
  }));

  const result = createPr(branch, user, token, { configuration: resolveConfiguration(process.env), rootDir, apiCall, log: () => {}, forceWithLease: true });
  assert.strictEqual(result.ok, true, 'createPr should succeed after stale-info retry');
  assert.strictEqual(pushAttempts, 2, 'should attempt push twice');
  assert.strictEqual(fetchCalled, true, 'should fetch before retrying');
  assert.deepStrictEqual(
    leaseArgs,
    [
      `--force-with-lease=refs/heads/${branch}:oldsha`,
      `--force-with-lease=refs/heads/${branch}:newsha`
    ],
    'should rebuild the explicit lease after fetching'
  );
});

test('createPr does not retry push on non-stale push failure', (t) => {
  const branch = 'mission/task-1089b';
  const user = 'gemini';
  const token = 'fake-token';
  const rootDir = '/tmp/fake-root';

  let pushAttempts = 0;

  mock.method(git, 'git', (args: Parameters<(typeof git)["git"]>[0]) => {
    if (args.includes('branch') && args.includes('--list')) return { signal: null, stderr: '',  status: 0, stdout: 'main\n' };
    if (args.includes('rev-parse') && args.at(-1) === 'refs/heads/main^{commit}') return { signal: null, stderr: '', status: 0, stdout: 'main-sha\n' };
    if (args.includes('rev-parse') && args.at(-1) === 'refs/remotes/review/main') return { signal: null, stderr: '', status: 0, stdout: 'main-sha\n' };
    if (args.includes('ls-remote')) {
      return { signal: null, status: 0, stdout: `abc123\trefs/heads/${branch}\n`, stderr: '' };
    }
    if (args.includes('rev-parse') && args.includes(`refs/remotes/review/${branch}^{commit}`)) {
      return { signal: null,  status: 0, stdout: 'abc123\n', stderr: '' };
    }
    if (args.includes('push') && args[args.length - 1] === branch) {
      pushAttempts++;
      return { signal: null, stdout: '',  status: 1, stderr: 'remote: Permission denied; quoted stale info' };
    }
    return { signal: null, stderr: '',  status: 0, stdout: '' };
  });

  const apiCall = mock.fn(forgejoApiFixture(() => ({ ok: false as const })));

  const result = createPr(branch, user, token, { configuration: resolveConfiguration(process.env), rootDir, apiCall, log: () => {}, forceWithLease: true });
  assert.strictEqual(result.ok, false, 'createPr should fail on non-stale push failure');
  assert.strictEqual(pushAttempts, 1, 'should attempt push only once for non-stale failure');
});

test('createPr fails cleanly on second consecutive stale rejection', (t) => {
  const branch = 'mission/task-1089c';
  const user = 'gemini';
  const token = 'fake-token';
  const rootDir = '/tmp/fake-root';

  let pushAttempts = 0;

  mock.method(git, 'git', (args: Parameters<(typeof git)["git"]>[0]) => {
    if (args.includes('branch') && args.includes('--list')) return { signal: null, stderr: '',  status: 0, stdout: 'main\n' };
    if (args.includes('rev-parse') && args.at(-1) === 'refs/heads/main^{commit}') return { signal: null, stderr: '', status: 0, stdout: 'main-sha\n' };
    if (args.includes('rev-parse') && args.at(-1) === 'refs/remotes/review/main') return { signal: null, stderr: '', status: 0, stdout: 'main-sha\n' };
    if (args.includes('fetch')) return { signal: null, stderr: '',  status: 0, stdout: '' };
    if (args.includes('rev-parse') && args.includes(`refs/remotes/review/${branch}^{commit}`)) {
      return { signal: null,  status: 0, stdout: 'abc123\n', stderr: '' };
    }
    if (args.includes('push') && args[args.length - 1] === branch) {
      pushAttempts++;
      return { failureReason: { version: 1, code: 'git-behind', source: 'git' }, signal: null, stdout: '', status: 1, stderr: `! [rejected] ${branch} (stale info)` };
    }
    return { signal: null, stderr: '',  status: 0, stdout: '' };
  });

  const apiCall = mock.fn(forgejoApiFixture(() => ({ ok: false as const })));

  const result = createPr(branch, user, token, { configuration: resolveConfiguration(process.env), rootDir, apiCall, log: () => {}, forceWithLease: true });
  assert.strictEqual(result.ok, false, 'createPr should fail cleanly after second consecutive stale rejection');
  assert.strictEqual(pushAttempts, 2, 'should attempt push exactly twice before giving up');
});

test('createPr fetches tracking ref before first push when local review ref is missing', (t) => {
  const branch = 'mission/task-1095-missing';
  const user = 'gemini';
  const token = 'fake-token';
  const rootDir = '/tmp/fake-root';

  let fetchCalls = 0;
  let pushArgs: (string | string)[] = [];

  mock.method(git, 'git', (args: Parameters<(typeof git)["git"]>[0]) => {
    if (args.includes('branch') && args.includes('--list')) return { signal: null, stderr: '',  status: 0, stdout: 'main\n' };
    if (args.includes('rev-parse') && args.at(-1) === 'refs/heads/main^{commit}') return { signal: null, stderr: '', status: 0, stdout: 'main-sha\n' };
    if (args.includes('rev-parse') && args.at(-1) === 'refs/remotes/review/main') return { signal: null, stderr: '', status: 0, stdout: 'main-sha\n' };
    if (args.includes('fetch')) {
      if (args.some(a => typeof a === 'string' && a.includes(`+refs/heads/${branch}:`))) fetchCalls++;
      return { signal: null,  status: 0, stdout: '', stderr: '' };
    }
    if (args.includes('rev-parse') && args.includes(`refs/remotes/review/${branch}^{commit}`)) {
      if (fetchCalls === 0) return { signal: null,  status: 128, stdout: '', stderr: 'unknown revision' };
      return { signal: null,  status: 0, stdout: 'fetchedsha\n', stderr: '' };
    }
    if (args.includes('rev-parse') && args.includes(`refs/remotes/origin/${branch}^{commit}`)) {
      return { signal: null,  status: 128, stdout: '', stderr: 'unknown revision' };
    }
    if (args.includes('push') && args[args.length - 1] === branch) {
      pushArgs = args;
      return { signal: null,  status: 0, stdout: '', stderr: '' };
    }
    return { signal: null,  status: 0, stdout: '', stderr: '' };
  });

  const apiCall = mock.fn(forgejoApiFixture((method, apiPath) => {
    if (method === 'GET' && apiPath.includes('/pulls?state=open')) return { ok: true as const, data: [] };
    if (method === 'GET' && apiPath.includes('/pulls?state=all')) return { ok: true as const, data: [] };
    if (method === 'POST' && apiPath === '/pulls') {
      return { ok: true as const, data: { html_url: 'http://pr/1095', number: 1095 } };
    }
    return { ok: false as const };
  }));

  const result = createPr(branch, user, token, { configuration: resolveConfiguration(process.env), rootDir, apiCall, log: () => {}, forceWithLease: true });
  assert.strictEqual(result.ok, true, 'createPr should fetch tracking ref before first push');
  assert.strictEqual(fetchCalls, 1, 'should fetch exactly once before first push');
  assert.ok(
    pushArgs.includes(`--force-with-lease=refs/heads/${branch}:fetchedsha`),
    'push should use the fetched tracking sha'
  );
});

test('createPr fails cleanly when tracking ref remains missing after fetch', (t) => {
  const branch = 'mission/task-1095-unresolved';
  const user = 'gemini';
  const token = 'fake-token';
  const rootDir = '/tmp/fake-root';

  let fetchCalls = 0;
  let pushAttempts = 0;

  mock.method(git, 'git', (args: Parameters<(typeof git)["git"]>[0]) => {
    if (args.includes('branch') && args.includes('--list')) return { signal: null, stderr: '',  status: 0, stdout: 'main\n' };
    if (args.includes('rev-parse') && args.at(-1) === 'refs/heads/main^{commit}') return { signal: null, stderr: '', status: 0, stdout: 'main-sha\n' };
    if (args.includes('rev-parse') && args.at(-1) === 'refs/remotes/review/main') return { signal: null, stderr: '', status: 0, stdout: 'main-sha\n' };
    if (args.includes('fetch')) {
      if (args.some(a => typeof a === 'string' && a.includes(`+refs/heads/${branch}:`))) fetchCalls++;
      return { signal: null,  status: 0, stdout: '', stderr: '' };
    }
    if (args.includes('rev-parse') && args.includes(`refs/remotes/review/${branch}^{commit}`)) {
      return { signal: null,  status: 128, stdout: '', stderr: 'unknown revision' };
    }
    if (args.includes('push') && args[args.length - 1] === branch) {
      pushAttempts++;
    }
    return { signal: null,  status: 0, stdout: '', stderr: '' };
  });

  const apiCall = mock.fn(forgejoApiFixture(() => ({ ok: false as const })));

  const result = createPr(branch, user, token, { configuration: resolveConfiguration(process.env), rootDir, apiCall, log: () => {}, forceWithLease: true });
  assert.strictEqual(result.ok, false, 'createPr should fail when no tracking ref is available after fetch');
  assert.strictEqual(fetchCalls, 1, 'should fetch once before failing');
  assert.strictEqual(pushAttempts, 0, 'should not push without an explicit lease sha');
  assert.ok(result.error != null);
  assert.match(result.error, new RegExp(`could not resolve tracking ref for ${branch}`));
  assert.ok(result.error != null);
  assert.match(result.error, new RegExp(`refs/remotes/review/${branch}`));
});

test('createPr fails without retrying push when stale-info refresh fetch fails', (t) => {
  const branch = 'mission/task-1095-refresh-fails';
  const user = 'gemini';
  const token = 'fake-token';
  const rootDir = '/tmp/fake-root';

  let pushAttempts = 0;
  let fetchCalls = 0;

  mock.method(git, 'git', (args: Parameters<(typeof git)["git"]>[0]) => {
    if (args.includes('branch') && args.includes('--list')) return { signal: null, stderr: '',  status: 0, stdout: 'main\n' };
    if (args.includes('rev-parse') && args.at(-1) === 'refs/heads/main^{commit}') return { signal: null, stderr: '', status: 0, stdout: 'main-sha\n' };
    if (args.includes('rev-parse') && args.at(-1) === 'refs/remotes/review/main') return { signal: null, stderr: '', status: 0, stdout: 'main-sha\n' };
    if (args.includes('fetch')) {
      if (args.some(a => typeof a === 'string' && a.includes(`+refs/heads/${branch}:`))) {
        fetchCalls++;
        return { signal: null,  status: 1, stdout: '', stderr: 'remote unavailable' };
      }
      return { signal: null,  status: 0, stdout: '', stderr: '' };
    }
    if (args.includes('rev-parse') && args.includes(`refs/remotes/review/${branch}^{commit}`)) {
      return { signal: null,  status: 0, stdout: 'abc123\n', stderr: '' };
    }
    if (args.includes('push') && args[args.length - 1] === branch) {
      pushAttempts++;
      return { failureReason: { version: 1, code: 'git-behind', source: 'git' }, signal: null, stdout: '', status: 1, stderr: `! [rejected] ${branch} (stale info)` };
    }
    return { signal: null,  status: 0, stdout: '', stderr: '' };
  });

  const apiCall = mock.fn(forgejoApiFixture(() => ({ ok: false as const })));

  const result = createPr(branch, user, token, { configuration: resolveConfiguration(process.env), rootDir, apiCall, log: () => {}, forceWithLease: true });
  assert.strictEqual(result.ok, false, 'createPr should fail when retry refresh cannot fetch');
  assert.strictEqual(pushAttempts, 1, 'should not attempt a second push after refresh fetch failure');
  assert.strictEqual(fetchCalls, 1, 'should attempt the retry refresh once');
  assert.ok(result.error != null);
  assert.match(result.error, new RegExp(`failed to refresh tracking ref for ${branch}`));
  assert.ok(result.error != null);
  assert.match(result.error, /remote unavailable/);
});

// ---------- Safety Hardening Regression Tests ----------

test('resolveForgejoHome returns a private missing fallback in test context when FORGEJO_HOME is unset', () => {
  const previousHome = process.env.FORGEJO_HOME;
  const previousTestContext = process.env.NODE_TEST_CONTEXT;
  delete process.env.FORGEJO_HOME;
  process.env.NODE_TEST_CONTEXT = '1';

  try {
    const resolved = resolveForgejoHome(undefined, resolveConfiguration(process.env));
    assert.ok(resolved.startsWith(path.join(os.tmpdir(), 'forgejo-test-home-')), 'Should return a private test fallback');
    assert.equal(fs.existsSync(resolved), false, 'Fallback remains missing so test discovery cannot find local credentials');
  } finally {
    if (previousHome !== undefined) process.env.FORGEJO_HOME = previousHome;
    else delete process.env.FORGEJO_HOME;
    if (previousTestContext !== undefined) process.env.NODE_TEST_CONTEXT = previousTestContext;
    else delete process.env.NODE_TEST_CONTEXT;
  }
});

test('isForgejoPath matches forgejo home descendants after path normalization', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'forgejo-path-guard-'));
  const previousHome = process.env.FORGEJO_HOME;
  process.env.FORGEJO_HOME = tmpRoot;

  try {
    assert.equal(isForgejoPath(tmpRoot, { configuration: resolveConfiguration(process.env) }), true);
    assert.equal(isForgejoPath(path.join(tmpRoot, 'tokens', '..', 'tokens', 'codex'), { configuration: resolveConfiguration(process.env) }), true);
    assert.equal(isForgejoPath(path.join(os.tmpdir(), 'not-forgejo'), { configuration: resolveConfiguration(process.env) }), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.FORGEJO_HOME;
    else process.env.FORGEJO_HOME = previousHome;
  }
});

// Regression: fetchReviewBranch must use '+' prefix so non-fast-forward tracking ref
// updates succeed after rebases. Fixed in task-1107, task-1130, and task-1134.
test('fetchReviewBranch uses force-update refspec to handle rebased branches', (t) => {
  let capturedArgs: { value: string[] | null } = { value: null };
  mock.method(git, 'git', (args: Parameters<(typeof git)["git"]>[0]) => {
    capturedArgs.value = args;
    return { signal: null,  status: 0, stdout: '', stderr: '' };
  });

  fetchReviewBranch('mission/task-regression', '/tmp/fake-root', { configuration: resolveConfiguration(process.env) });

  assert.ok(capturedArgs.value, 'git should have been called');
  const refspec = capturedArgs.value.find((a) => a.includes('refs/heads/'));
  assert.ok(refspec, 'refspec argument should be present');
  assert.ok(
    refspec.startsWith('+'),
    `refspec must start with "+" for forced tracking ref update, got: ${refspec}`
  );
});

// TASK-1317/TASK-2829: first-push detection uses the remote query exit code,
// so translated diagnostics cannot change whether the branch is absent.
test('fetchReviewBranch identifies a missing remote ref independently of locale', () => {
  const calls: string[][] = [];
  mock.method(git, 'git', (args: string[]) => {
    calls.push(args);
    return args.includes('ls-remote')
      ? { signal: null, status: 2, stdout: '', stderr: '' }
      : { signal: null, status: 128, stdout: '', stderr: 'kunde inte hitta fjärr-referensen' };
  });
  const result = fetchReviewBranch('mission/task-1317', '/tmp/fake-root', { configuration: resolveConfiguration(process.env) });
  assert.equal(result.status, 128);
  assert.equal(result.stderr, 'kunde inte hitta fjärr-referensen');
  assert.equal(result.failureReason?.code, 'git-remote-missing');
  assert.equal(calls.length, 2);
  assert.ok(calls[1].includes('--exit-code'));
  assert.ok(calls[1].includes('refs/heads/mission/task-1317'));
});

test('fetchReviewBranch uses authenticated review url when a token is available', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forgejo-fetch-auth-'));
  let capturedArgs: { value: string[] | null } = { value: null };
  try {
    fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({
      product: { name: 'Test Project' },
      adapters: {
        tasks: { provider: 'backlog-md', storage: 'backlog' },
        missions: { baseDir: 'docs/missions', branchPrefix: 'mission/', worktreePattern: '../<repo>-<slug>' },
        verification: { command: 'npm test' },
        review: { provider: 'forgejo', baseUrl: 'http://localhost:3300', remote: 'review', repo: 'magnus/testproj' },
        agents: { commandEnvPrefix: 'AUTONOMOUS_REVIEW_' },
      },
    }, null, 2), 'utf8');

    mock.method(git, 'git', (args: Parameters<(typeof git)["git"]>[0]) => {
      capturedArgs.value = args;
      return { signal: null,  status: 0, stdout: '', stderr: '' };
    });

    fetchReviewBranch('main', root, { configuration: resolveConfiguration(process.env), user: 'codex', token: 'token-123' });

    assert.ok(capturedArgs.value, 'git should have been called');
    const baseUrl = process.env.FORGEJO_URL || 'http://localhost:3300';
    assert.ok(
      capturedArgs.value.includes(`http://codex:token-123@${baseUrl.replace(/^https?:\/\//, '')}/magnus/testproj.git`),
      `expected authenticated fetch url, got: ${capturedArgs.value.join(' ')}`
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('createPr targets the recorded feature-branch base when a same-named tag points at another commit', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forgejo-config-pr-base-'));
  try {
    fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({
      product: { name: 'Test Project' },
      adapters: {
        tasks: { provider: 'backlog-md', storage: 'backlog' },
        missions: { baseDir: 'docs/missions', branchPrefix: 'mission/', primaryBranch: 'main', worktreePattern: '../<repo>-<slug>' },
        verification: { command: 'npm test' },
        review: { provider: 'forgejo', baseUrl: 'http://localhost:3300', remote: 'review', repo: 'magnus/testproj' },
        agents: { commandEnvPrefix: 'AUTONOMOUS_REVIEW_' },
      },
    }, null, 2), 'utf8');

    // Create a MISSION.md with a recorded feature-branch base
    const year = String(new Date().getFullYear());
    const missionDir = path.join(root, 'docs', 'missions', year, 'task-300');
    fs.mkdirSync(missionDir, { recursive: true });
    fs.writeFileSync(path.join(missionDir, 'MISSION.md'), '# Mission: task-300\n\nBase-Branch: feat/x\n');

    const gitCalls: string[][] = [];
    mock.method(git, 'git', (args: Parameters<(typeof git)["git"]>[0]) => {
      gitCalls.push(args);
      if (args.includes('show-ref')) return { signal: null,  status: 0, stdout: '', stderr: '' };
      if (args.includes('push')) return { signal: null,  status: 0, stdout: '', stderr: '' };
      if (args.includes('rev-parse') && args.at(-1) === 'refs/heads/main^{commit}') return { signal: null, status: 0, stdout: 'main-sha\n', stderr: '' };
      if (args.includes('rev-parse') && args.at(-1) === 'refs/remotes/review/main') return { signal: null, status: 0, stdout: 'main-sha\n', stderr: '' };
      if (args.includes('rev-parse') && args.at(-1) === 'feat/x') return { signal: null, status: 0, stdout: 'feat-tag-sha\n', stderr: '' };
      if (args.includes('rev-parse') && args.at(-1) === 'refs/heads/feat/x^{commit}') return { signal: null, status: 0, stdout: 'feat-local-sha\n', stderr: '' };
      if (args.includes('rev-parse') && args.at(-1) === 'refs/remotes/review/feat/x') return { signal: null, status: 0, stdout: 'feat-remote-sha\n', stderr: '' };
      if (args.includes('ls-remote')) return { signal: null, status: 0, stdout: 'feat-local-sha\trefs/heads/feat/x\n', stderr: '' };
      if (args.includes('merge-base') && args.includes('--is-ancestor')) return { signal: null, status: 0, stdout: '', stderr: '' };
      if (args.includes('rev-parse')) return { signal: null,  status: 0, stdout: 'abc123\n', stderr: '' };
      return { signal: null,  status: 0, stdout: '', stderr: '' };
    });

    const apiCalls: { method: string; apiPath: string; token: string | undefined; body: unknown; options: ForgejoApiOptions; }[] = [];
    const apiCall = mock.fn(forgejoApiFixture((method, apiPath, token, body, options = {}) => {
      apiCalls.push({ method, apiPath, token, body, options });
      if (method === 'GET' && apiPath.includes('/pulls?state=open')) return { ok: true as const, data: [] };
      if (method === 'GET' && apiPath.includes('/pulls?state=all')) return { ok: true as const, data: [] };
      if (method === 'POST' && apiPath === '/pulls') {
        assert.ok(gitCalls.some(args => args.includes('push') && args.includes('feat-local-sha:refs/heads/feat/x')));
        return { ok: true as const, data: { html_url: 'http://localhost:3300/magnus/testproj/pulls/2', number: 2 } };
      }
      return { ok: false as const, data: null };
    }));

    const result = createPr('mission/task-300', 'mistral', 'token-456', { configuration: resolveConfiguration(process.env), rootDir: root, apiCall, log: () => {} });
    assert.equal(result.ok, true);
    // The PR base should be the recorded feature-branch, not 'main'
    assert.ok(apiCalls.some(call => call.method === 'POST' && call.body && typeof call.body === 'object' && 'base' in call.body && call.body.base === 'feat/x'), `Expected PR base 'feat/x', found: ${JSON.stringify(apiCalls.find(c => c.method === 'POST' && c.body)?.body)}`);
    // The feature base branch must be mirrored to the review remote so the PR
    // base resolves server-side; otherwise PR creation fails.
    assert.ok(gitCalls.every(args => !args.includes('feat-tag-sha:refs/heads/feat/x')));
    assert.ok(
      gitCalls.some(args => args.includes('push') && args.includes('feat-local-sha:refs/heads/feat/x')),
      `Expected feature base branch 'feat/x' to be pushed, got pushes: ${JSON.stringify(gitCalls.filter(a => a.includes('push')))}`
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('createPr overwrites a diverged primary base holding unique Forgejo content with force-with-lease and warns', (t) => {
  const branch = 'mission/task-2900';
  const user = 'gemini';
  const token = 'fake-token';
  const rootDir = '/tmp/fake-root';
  const localSha = 'local-main-sha';
  const fetchedSha = 'remote-unique-sha';
  const pushes: string[][] = [];
  const logs: string[] = [];
  const ok = (stdout = '') => ({ signal: null, status: 0, stdout, stderr: '' });

  mock.method(git, 'git', (args: Parameters<(typeof git)["git"]>[0]) => {
    if (args.includes('branch') && args.includes('--list')) return ok('main\n');
    if (args.includes('fetch')) return ok('');
    if (args.includes('rev-parse') && args.at(-1) === 'refs/heads/main^{commit}') return ok(`${localSha}\n`);
    if (args.includes('rev-parse') && args.at(-1) === 'refs/remotes/review/main') return ok(`${fetchedSha}\n`);
    if (args.includes('rev-parse') && args.at(-1) === `${localSha}^{tree}`) return ok('tree-local\n');
    if (args.includes('ls-remote')) return ok(`${localSha}\trefs/heads/main\n`);
    if (args.includes('merge-base') && args.includes('--is-ancestor')) return { signal: null, status: 1, stdout: '', stderr: '' };
    if (args.includes('merge-tree')) return ok('tree-with-remote-content\n');
    if (args.includes('push')) { pushes.push(args); return ok(''); }
    return ok('');
  });

  const apiCall = mock.fn(forgejoApiFixture((method, apiPath) => {
    if (method === 'GET' && apiPath.includes('/pulls?state=open')) return { ok: true as const, data: [] };
    if (method === 'GET' && apiPath.includes('/pulls?state=all')) return { ok: true as const, data: [] };
    if (method === 'POST' && apiPath === '/pulls') {
      return { ok: true as const, data: { html_url: 'http://pr/2900', number: 2900 } };
    }
    return { ok: false as const };
  }));

  const result = createPr(branch, user, token, { configuration: resolveConfiguration(process.env), rootDir, apiCall, log: message => logs.push(message) });
  assert.strictEqual(result.ok, true, 'PR creation succeeds over a diverged base with unique remote content');
  assert.strictEqual(result.prNumber, 2900);
  const basePush = pushes.find(args => args.includes(`${localSha}:refs/heads/main`));
  assert.ok(basePush, 'a base push reaches Forgejo main');
  assert.ok(basePush.includes(`--force-with-lease=main:${fetchedSha}`), 'the base overwrite is a lease pinned to the fetched SHA');
  assert.ok(logs.some(line => line.includes('WARNING') && line.includes(fetchedSha) && line.includes('overwritten SHA')),
    `warning names the overwritten SHA, got: ${logs.join(' | ')}`);
});

test('createPr retries a raced diverged-base lease after re-fetching and still succeeds', (t) => {
  const branch = 'mission/task-2901';
  const user = 'gemini';
  const token = 'fake-token';
  const rootDir = '/tmp/fake-root';
  const localSha = 'local-main-sha';
  let fetchMainCalls = 0;
  let fetchedSha = 'remote-race-1';
  const basePushes: string[][] = [];
  const logs: string[] = [];
  const ok = (stdout = '') => ({ signal: null, status: 0, stdout, stderr: '' });

  mock.method(git, 'git', (args: Parameters<(typeof git)["git"]>[0]) => {
    if (args.includes('branch') && args.includes('--list')) return ok('main\n');
    if (args.includes('fetch')) {
      if (args.some(a => typeof a === 'string' && a.includes('+refs/heads/main:'))) {
        fetchMainCalls++;
        if (fetchMainCalls === 2) fetchedSha = 'remote-race-2';
      }
      return ok('');
    }
    if (args.includes('rev-parse') && args.at(-1) === 'refs/heads/main^{commit}') return ok(`${localSha}\n`);
    if (args.includes('rev-parse') && args.at(-1) === 'refs/remotes/review/main') return ok(`${fetchedSha}\n`);
    if (args.includes('rev-parse') && args.at(-1) === `${localSha}^{tree}`) return ok('tree-local\n');
    if (args.includes('ls-remote')) return ok(`${localSha}\trefs/heads/main\n`);
    if (args.includes('merge-base') && args.includes('--is-ancestor')) return { signal: null, status: 1, stdout: '', stderr: '' };
    if (args.includes('merge-tree')) return ok('tree-with-remote-content\n');
    if (args.includes('push')) {
      if (args.includes(`${localSha}:refs/heads/main`)) {
        basePushes.push(args);
        if (basePushes.length === 1) {
          return { signal: null, status: 1, stdout: '', stderr: '', failureReason: { version: 1 as const, code: 'git-behind' as const, source: 'git' as const } };
        }
      }
      return ok('');
    }
    return ok('');
  });

  const apiCall = mock.fn(forgejoApiFixture((method, apiPath) => {
    if (method === 'GET' && apiPath.includes('/pulls?state=open')) return { ok: true as const, data: [] };
    if (method === 'GET' && apiPath.includes('/pulls?state=all')) return { ok: true as const, data: [] };
    if (method === 'POST' && apiPath === '/pulls') {
      return { ok: true as const, data: { html_url: 'http://pr/2901', number: 2901 } };
    }
    return { ok: false as const };
  }));

  const result = createPr(branch, user, token, { configuration: resolveConfiguration(process.env), rootDir, apiCall, log: message => logs.push(message) });
  assert.strictEqual(result.ok, true, 'PR creation succeeds after retrying a raced base lease');
  assert.strictEqual(fetchMainCalls, 2, 'the raced lease re-fetches the Forgejo base');
  assert.strictEqual(basePushes.length, 2, 'the base overwrite is attempted twice');
  assert.ok(basePushes[0]!.includes('--force-with-lease=main:remote-race-1'));
  assert.ok(basePushes[1]!.includes('--force-with-lease=main:remote-race-2'));
  const warnings = logs.filter(line => line.includes('WARNING'));
  assert.strictEqual(warnings.length, 1, `only the completed overwrite warns, got: ${logs.join(' | ')}`);
  assert.ok(warnings[0].includes('remote-race-2') && warnings[0].includes('overwritten SHA'),
    `warning identifies the SHA replaced by the successful lease, got: ${warnings.join(' | ')}`);
  assert.ok(!logs.some(line => line.includes('WARNING') && line.includes('remote-race-1')),
    'the rejected lease SHA is not reported as overwritten');
  assert.ok(logs.some(line => line.includes('lease raced')), `retry is logged, got: ${logs.join(' | ')}`);
});

test('createPr overwrites a diverged feature PR base with force-with-lease and warns', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forgejo-feature-overwrite-'));
  try {
    fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({
      product: { name: 'Test Project' },
      adapters: {
        tasks: { provider: 'backlog-md', storage: 'backlog' },
        missions: { baseDir: 'docs/missions', branchPrefix: 'mission/', primaryBranch: 'main', worktreePattern: '../<repo>-<slug>' },
        verification: { command: 'npm test' },
        review: { provider: 'forgejo', baseUrl: 'http://localhost:3300', remote: 'review', repo: 'magnus/testproj' },
        agents: { commandEnvPrefix: 'AUTONOMOUS_REVIEW_' },
      },
    }, null, 2), 'utf8');
    const year = String(new Date().getFullYear());
    const missionDir = path.join(root, 'docs', 'missions', year, 'task-300');
    fs.mkdirSync(missionDir, { recursive: true });
    fs.writeFileSync(path.join(missionDir, 'MISSION.md'), '# Mission: task-300\n\nBase-Branch: feat/x\n');

    const pushes: string[][] = [];
    const logs: string[] = [];
    const ok = (stdout = '') => ({ signal: null, status: 0, stdout, stderr: '' });
    mock.method(git, 'git', (args: Parameters<(typeof git)["git"]>[0]) => {
      if (args.includes('branch') && args.includes('--list')) return ok('main\n');
      if (args.includes('fetch')) return ok('');
      if (args.includes('rev-parse') && args.at(-1) === 'refs/heads/main^{commit}') return ok('main-sha\n');
      if (args.includes('rev-parse') && args.at(-1) === 'refs/remotes/review/main') return ok('main-sha\n');
      if (args.includes('rev-parse') && args.at(-1) === 'refs/heads/feat/x^{commit}') return ok('feat-local-sha\n');
      if (args.includes('rev-parse') && args.at(-1) === 'refs/remotes/review/feat/x') return ok('feat-remote-unique\n');
      if (args.includes('rev-parse') && args.at(-1) === 'feat-local-sha^{tree}') return ok('tree-local\n');
      if (args.includes('ls-remote')) return ok('feat-local-sha\trefs/heads/feat/x\n');
      if (args.includes('merge-base') && args.includes('--is-ancestor')) return { signal: null, status: 1, stdout: '', stderr: '' };
      if (args.includes('merge-tree')) return ok('tree-with-remote-content\n');
      if (args.includes('push')) { pushes.push(args); return ok(''); }
      return ok('');
    });

    const apiCalls: { method: string; apiPath: string; body: unknown }[] = [];
    const apiCall = mock.fn(forgejoApiFixture((method, apiPath, token, body) => {
      apiCalls.push({ method, apiPath, body });
      if (method === 'GET' && apiPath.includes('/pulls?state=open')) return { ok: true as const, data: [] };
      if (method === 'GET' && apiPath.includes('/pulls?state=all')) return { ok: true as const, data: [] };
      if (method === 'POST' && apiPath === '/pulls') {
        return { ok: true as const, data: { html_url: 'http://localhost:3300/magnus/testproj/pulls/3', number: 3 } };
      }
      return { ok: false as const, data: null };
    }));

    const result = createPr('mission/task-300', 'mistral', 'token-456', { configuration: resolveConfiguration(process.env), rootDir: root, apiCall, log: message => logs.push(message) });
    assert.strictEqual(result.ok, true);
    assert.ok(apiCalls.some(call => call.method === 'POST' && call.body && typeof call.body === 'object' && 'base' in call.body && call.body.base === 'feat/x'));
    const featurePush = pushes.find(args => args.includes('feat-local-sha:refs/heads/feat/x'));
    assert.ok(featurePush, 'feature base overwrite reaches the review remote');
    assert.ok(featurePush.includes('--force-with-lease=feat/x:feat-remote-unique'));
    assert.ok(logs.some(line => line.includes('WARNING') && line.includes('feat-remote-unique') && line.includes('overwritten SHA')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('createPr fails before any push when a recorded feature PR base is missing locally', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forgejo-feature-missing-'));
  try {
    fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({
      product: { name: 'Test Project' },
      adapters: {
        tasks: { provider: 'backlog-md', storage: 'backlog' },
        missions: { baseDir: 'docs/missions', branchPrefix: 'mission/', primaryBranch: 'main', worktreePattern: '../<repo>-<slug>' },
        verification: { command: 'npm test' },
        review: { provider: 'forgejo', baseUrl: 'http://localhost:3300', remote: 'review', repo: 'magnus/testproj' },
        agents: { commandEnvPrefix: 'AUTONOMOUS_REVIEW_' },
      },
    }, null, 2), 'utf8');
    const year = String(new Date().getFullYear());
    const missionDir = path.join(root, 'docs', 'missions', year, 'task-301');
    fs.mkdirSync(missionDir, { recursive: true });
    fs.writeFileSync(path.join(missionDir, 'MISSION.md'), '# Mission: task-301\n\nBase-Branch: feat/missing\n');

    const pushes: string[][] = [];
    const gitCalls: string[][] = [];
    const ok = (stdout = '') => ({ signal: null, status: 0, stdout, stderr: '' });
    mock.method(git, 'git', (args: Parameters<(typeof git)["git"]>[0]) => {
      gitCalls.push(args);
      if (args.includes('branch') && args.includes('--list')) return ok('main\n');
      if (args.includes('show-ref')) return { signal: null, status: 1, stdout: '', stderr: '' };
      if (args.includes('fetch')) return ok('');
      // Primary needs reconciliation (local advanced past Forgejo main): a push
      // here would be a visible side effect before the missing base check.
      if (args.includes('rev-parse') && args.at(-1) === 'refs/heads/main^{commit}') return ok('main-sha\n');
      if (args.includes('rev-parse') && args.at(-1) === 'refs/remotes/review/main') return ok('main-older\n');
      if (args.includes('rev-parse') && args.at(-1) === 'main-sha^{tree}') return ok('tree-main\n');
      if (args.includes('merge-base') && args.includes('--is-ancestor')) return ok('');
      if (args.includes('push')) pushes.push(args);
      return ok('');
    });

    const apiCall = mock.fn(forgejoApiFixture(() => ({ ok: false as const })));
    const result = createPr('mission/task-301', 'mistral', 'token-456', { configuration: resolveConfiguration(process.env), rootDir: root, apiCall, log: () => {} });
    assert.strictEqual(result.ok, false);
    assert.match(result.error ?? '', /failed to sync PR base branch feat\/missing/);
    assert.match(result.error ?? '', /does not exist/);
    assert.ok(gitCalls.some(args => args.includes('show-ref') && args.includes('refs/heads/feat/missing')));
    assert.strictEqual(pushes.length, 0, 'a missing local base must fail before any push, including reconciling the primary');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('createPr rejects a tag named like a recorded feature PR base before any push', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forgejo-feature-tag-'));
  try {
    fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({
      product: { name: 'Test Project' },
      adapters: {
        tasks: { provider: 'backlog-md', storage: 'backlog' },
        missions: { baseDir: 'docs/missions', branchPrefix: 'mission/', primaryBranch: 'main', worktreePattern: '../<repo>-<slug>' },
        verification: { command: 'npm test' },
        review: { provider: 'forgejo', baseUrl: 'http://localhost:3300', remote: 'review', repo: 'magnus/testproj' },
        agents: { commandEnvPrefix: 'AUTONOMOUS_REVIEW_' },
      },
    }, null, 2), 'utf8');
    const year = String(new Date().getFullYear());
    const missionDir = path.join(root, 'docs', 'missions', year, 'task-302');
    fs.mkdirSync(missionDir, { recursive: true });
    fs.writeFileSync(path.join(missionDir, 'MISSION.md'), '# Mission: task-302\n\nBase-Branch: feat/tagged\n');

    const pushes: string[][] = [];
    const ok = (stdout = '') => ({ signal: null, status: 0, stdout, stderr: '' });
    mock.method(git, 'git', (args: Parameters<(typeof git)["git"]>[0]) => {
      if (args.includes('branch') && args.includes('--list')) return ok('main\n');
      // A tag named like the base satisfies unqualified rev-parse but not refs/heads.
      if (args.includes('show-ref')) return { signal: null, status: 1, stdout: '', stderr: '' };
      if (args.includes('rev-parse') && args.at(-1) === 'refs/heads/main^{commit}') return ok('main-sha\n');
      if (args.includes('rev-parse') && args.at(-1) === 'refs/remotes/review/main') return ok('main-older\n');
      if (args.includes('rev-parse') && args.at(-1) === 'feat/tagged') return ok('tag-sha\n');
      if (args.includes('push')) pushes.push(args);
      return ok('');
    });

    const apiCall = mock.fn(forgejoApiFixture(() => ({ ok: false as const })));
    const result = createPr('mission/task-302', 'mistral', 'token-456', { configuration: resolveConfiguration(process.env), rootDir: root, apiCall, log: () => {} });
    assert.strictEqual(result.ok, false);
    assert.match(result.error ?? '', /failed to sync PR base branch feat\/tagged/);
    assert.match(result.error ?? '', /does not exist locally/);
    assert.strictEqual(pushes.length, 0, 'a tag with the base name must not push the primary or mission branch');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('createPr overwrites a diverged base with unrelated histories using a fetched-SHA lease', () => {
  const branch = 'mission/task-2902';
  const user = 'gemini';
  const token = 'fake-token';
  const rootDir = '/tmp/fake-root';
  const localSha = 'local-unrelated-main';
  const fetchedSha = 'remote-unrelated-main';
  const pushes: string[][] = [];
  const logs: string[] = [];
  const ok = (stdout = '') => ({ signal: null, status: 0, stdout, stderr: '' });

  mock.method(git, 'git', (args: Parameters<(typeof git)["git"]>[0]) => {
    if (args.includes('branch') && args.includes('--list')) return ok('main\n');
    if (args.includes('fetch')) return ok('');
    if (args.includes('rev-parse') && args.at(-1) === 'refs/heads/main^{commit}') return ok(`${localSha}\n`);
    if (args.includes('rev-parse') && args.at(-1) === 'refs/remotes/review/main') return ok(`${fetchedSha}\n`);
    if (args.includes('rev-parse') && args.at(-1) === `${localSha}^{tree}`) return ok('tree-local\n');
    if (args.includes('ls-remote')) return ok(`${localSha}\trefs/heads/main\n`);
    if (args.includes('merge-base') && args.includes('--is-ancestor')) return { signal: null, status: 1, stdout: '', stderr: '' };
    if (args.includes('merge-tree')) {
      return { signal: null, status: 128, stdout: '', stderr: 'fatal: refusing to merge unrelated histories\n' };
    }
    if (args.includes('push')) { pushes.push(args); return ok(''); }
    return ok('');
  });

  const apiCall = mock.fn(forgejoApiFixture((method, apiPath) => {
    if (method === 'GET' && apiPath.includes('/pulls?state=open')) return { ok: true as const, data: [] };
    if (method === 'GET' && apiPath.includes('/pulls?state=all')) return { ok: true as const, data: [] };
    if (method === 'POST' && apiPath === '/pulls') {
      return { ok: true as const, data: { html_url: 'http://pr/2902', number: 2902 } };
    }
    return { ok: false as const };
  }));

  const result = createPr(branch, user, token, { configuration: resolveConfiguration(process.env), rootDir, apiCall, log: message => logs.push(message) });
  assert.strictEqual(result.ok, true, 'unrelated histories must not block PR creation');
  assert.strictEqual(result.prNumber, 2902);
  const basePush = pushes.find(args => args.includes(`${localSha}:refs/heads/main`));
  assert.ok(basePush, 'a base push reaches Forgejo main');
  assert.ok(basePush.includes(`--force-with-lease=main:${fetchedSha}`), 'the overwrite lease is pinned to the fetched unrelated SHA');
  assert.ok(!basePush.includes('--force'), 'the overwrite never uses blind force');
  assert.ok(logs.some(line => line.includes('WARNING') && line.includes(fetchedSha) && line.includes('overwritten SHA')),
    `warning names the overwritten SHA, got: ${logs.join(' | ')}`);
});

for (const scenario of ['the client after a race', 'the server after a ref update race', 'the server after an old value mismatch', 'the server with an unchanged ref']) {
  test(`createPr handles a fast-forward base push rejected by ${scenario}`, () => {
    const branch = 'mission/task-2903';
    const user = 'gemini';
    const token = 'fake-token';
    const rootDir = '/tmp/fake-root';
    const localSha = 'local-ff-main';
    let fetchedSha = 'remote-ancestor-main';
    const expectedSha = fetchedSha;
    const racedSha = 'remote-sibling-main';
    const clientRejected = scenario === 'the client after a race';
    const permanentFailure = scenario === 'the server with an unchanged ref';
    const rejection = scenario === 'the server after an old value mismatch'
      ? 'incorrect old value provided'
      : 'failed to update ref';
    let fetchMainCalls = 0;
    let refChecks = 0;
    const basePushes: string[][] = [];
    const logs: string[] = [];
    const ok = (stdout = '') => ({ signal: null, status: 0, stdout, stderr: '' });

    mock.method(git, 'git', (args: Parameters<(typeof git)["git"]>[0]) => {
      if (args.includes('branch') && args.includes('--list')) return ok('main\n');
      if (args.includes('fetch')) {
        if (args.some(a => typeof a === 'string' && a.includes('+refs/heads/main:'))) {
          fetchMainCalls++;
          if (fetchMainCalls === 2) fetchedSha = racedSha;
        }
        return ok('');
      }
      if (args.includes('ls-remote')) {
        refChecks++;
        const remote = args[args.indexOf('--refs') + 1];
        assert.ok(remote?.endsWith('/magnus/race-target.git'));
        assert.equal(args.at(-1), 'refs/heads/main');
        return ok(`${basePushes.length === 2 ? localSha : permanentFailure ? expectedSha : racedSha}\trefs/heads/main\n`);
      }
      if (args.includes('rev-parse') && args.at(-1) === 'refs/heads/main^{commit}') return ok(`${localSha}\n`);
      if (args.includes('rev-parse') && args.at(-1) === 'refs/remotes/review/main') return ok(`${fetchedSha}\n`);
      if (args.includes('rev-parse') && args.at(-1) === `${localSha}^{tree}`) return ok('tree-local\n');
      if (args.includes('merge-base') && args.includes('--is-ancestor')) {
        return { signal: null, status: fetchedSha === 'remote-ancestor-main' ? 0 : 1, stdout: '', stderr: '' };
      }
      if (args.includes('merge-tree')) return ok('tree-with-sibling-content\n');
      if (args.includes('push')) {
        if (args.includes(`${localSha}:refs/heads/main`)) {
          basePushes.push(args);
          if (basePushes.length === 1) {
            return {
              signal: null, status: 1, stdout: '',
              stderr: clientRejected
                ? ' ! [rejected] main -> main (fetch first)'
                : ` ! [remote rejected] main -> main (${rejection})`,
              failureReason: { version: 1 as const, code: 'git-failed' as const, source: 'git' as const }
            };
          }
        }
        return ok('');
      }
      return ok('');
    });

    const apiCall = mock.fn(forgejoApiFixture((method, apiPath) => {
      if (method === 'GET' && apiPath.includes('/pulls?state=open')) return { ok: true as const, data: [] };
      if (method === 'GET' && apiPath.includes('/pulls?state=all')) return { ok: true as const, data: [] };
      if (method === 'POST' && apiPath === '/pulls') {
        return { ok: true as const, data: { html_url: 'http://pr/2903', number: 2903 } };
      }
      return { ok: false as const };
    }));

    const configuration = resolveConfiguration({ ...process.env, FORGEJO_REPO: 'magnus/race-target' });
    const result = createPr(branch, user, token, { configuration, rootDir, apiCall, log: message => logs.push(message) });
    assert.equal(refChecks, clientRejected || permanentFailure ? 1 : 2);
    if (permanentFailure) {
      assert.equal(result.ok, false);
      assert.match(result.error ?? '', /failed to update ref/);
      assert.equal(fetchMainCalls, 1);
      assert.equal(basePushes.length, 1);
      return;
    }
    assert.strictEqual(result.ok, true, 'PR creation re-fetches after the raced fast-forward rejection');
    assert.strictEqual(fetchMainCalls, 2, 'the raced base is re-fetched');
    assert.strictEqual(basePushes.length, 2, 'base push is retried after the rejection');
    assert.ok(!basePushes[0]!.some(arg => arg.startsWith('--force')), 'first attempt is a plain fast-forward push');
    assert.ok(basePushes[1]!.includes('--force-with-lease=main:remote-sibling-main'),
      'retry applies the overwrite policy with a lease pinned to the sibling SHA');
    assert.ok(logs.some(line => line.includes('WARNING') && line.includes('remote-sibling-main') && line.includes('overwritten SHA')),
      `warning names swapped sibling SHA, got: ${logs.join(' | ')}`);
    assert.ok(logs.some(line => line.includes('lease raced')), `retry is logged, got: ${logs.join(' | ')}`);
  });
}

test('createPr retries when a missing Forgejo base appears before the create push', () => {
  const branch = 'mission/task-2904';
  const user = 'gemini';
  const token = 'fake-token';
  const rootDir = '/tmp/fake-root';
  const localSha = 'local-create-main';
  const fetchedSha = 'remote-created-main';
  let fetchMainCalls = 0;
  const basePushes: string[][] = [];
  const logs: string[] = [];
  const ok = (stdout = '') => ({ signal: null, status: 0, stdout, stderr: '' });

  mock.method(git, 'git', (args: Parameters<(typeof git)["git"]>[0]) => {
    if (args.includes('branch') && args.includes('--list')) return ok('main\n');
    if (args.includes('fetch')) {
      if (args.some(a => typeof a === 'string' && a.includes('+refs/heads/main:'))) {
        fetchMainCalls++;
        if (fetchMainCalls === 1) {
          return {
            signal: null, status: 128, stdout: '', stderr: 'remote ref missing',
            failureReason: { version: 1 as const, code: 'git-remote-missing' as const, source: 'git' as const }
          };
        }
      }
      return ok('');
    }
    if (args.includes('rev-parse') && args.at(-1) === 'refs/heads/main^{commit}') return ok(`${localSha}\n`);
    if (args.includes('rev-parse') && args.at(-1) === 'refs/remotes/review/main') return ok(`${fetchedSha}\n`);
    if (args.includes('rev-parse') && args.at(-1) === `${localSha}^{tree}`) return ok('tree-local\n');
    if (args.includes('ls-remote')) return ok(`${localSha}\trefs/heads/main\n`);
    if (args.includes('merge-base') && args.includes('--is-ancestor')) return { signal: null, status: 1, stdout: '', stderr: '' };
    if (args.includes('merge-tree')) return ok('tree-with-created-content\n');
    if (args.includes('push')) {
      if (args.includes(`${localSha}:refs/heads/main`)) {
        basePushes.push(args);
        if (basePushes.length === 1) {
          return {
            signal: null, status: 1, stdout: '',
            stderr: ' ! [rejected] main -> main (fetch first)',
            failureReason: { version: 1 as const, code: 'git-failed' as const, source: 'git' as const }
          };
        }
      }
      return ok('');
    }
    return ok('');
  });

  const apiCall = mock.fn(forgejoApiFixture((method, apiPath) => {
    if (method === 'GET' && apiPath.includes('/pulls?state=open')) return { ok: true as const, data: [] };
    if (method === 'GET' && apiPath.includes('/pulls?state=all')) return { ok: true as const, data: [] };
    if (method === 'POST' && apiPath === '/pulls') {
      return { ok: true as const, data: { html_url: 'http://pr/2904', number: 2904 } };
    }
    return { ok: false as const };
  }));

  const result = createPr(branch, user, token, { configuration: resolveConfiguration(process.env), rootDir, apiCall, log: message => logs.push(message) });
  assert.strictEqual(result.ok, true, 'PR creation re-fetches after a raced missing-ref create push');
  assert.strictEqual(fetchMainCalls, 2, 'the missing base is re-fetched');
  assert.strictEqual(basePushes.length, 2, 'base create push is retried after the rejection');
  assert.ok(!basePushes[0]!.some(arg => arg.startsWith('--force')), 'first attempt is a plain create push');
  assert.ok(basePushes[1]!.includes(`--force-with-lease=main:${fetchedSha}`),
    'retry applies the overwrite policy with a lease pinned to the created SHA');
  assert.ok(logs.some(line => line.includes('WARNING') && line.includes(fetchedSha) && line.includes('overwritten SHA')),
    `warning names created SHA, got: ${logs.join(' | ')}`);
});

test('createPr keeps retrying raced diverged-base leases without a rejection cap', () => {
  const branch = 'mission/task-2905';
  const user = 'gemini';
  const token = 'fake-token';
  const rootDir = '/tmp/fake-root';
  const localSha = 'local-race-main';
  let fetchedSha = 'remote-race-0';
  let fetchMainCalls = 0;
  const basePushes: string[][] = [];
  const logs: string[] = [];
  const ok = (stdout = '') => ({ signal: null, status: 0, stdout, stderr: '' });

  mock.method(git, 'git', (args: Parameters<(typeof git)["git"]>[0]) => {
    if (args.includes('branch') && args.includes('--list')) return ok('main\n');
    if (args.includes('fetch')) {
      if (args.some(a => typeof a === 'string' && a.includes('+refs/heads/main:'))) {
        fetchMainCalls++;
        fetchedSha = `remote-race-${fetchMainCalls}`;
      }
      return ok('');
    }
    if (args.includes('rev-parse') && args.at(-1) === 'refs/heads/main^{commit}') return ok(`${localSha}\n`);
    if (args.includes('rev-parse') && args.at(-1) === 'refs/remotes/review/main') return ok(`${fetchedSha}\n`);
    if (args.includes('rev-parse') && args.at(-1) === `${localSha}^{tree}`) return ok('tree-local\n');
    if (args.includes('ls-remote')) return ok(`${localSha}\trefs/heads/main\n`);
    if (args.includes('merge-base') && args.includes('--is-ancestor')) return { signal: null, status: 1, stdout: '', stderr: '' };
    if (args.includes('merge-tree')) return ok('tree-with-remote-content\n');
    if (args.includes('push')) {
      if (args.includes(`${localSha}:refs/heads/main`)) {
        basePushes.push(args);
        if (basePushes.length <= 3) {
          return {
            signal: null, status: 1, stdout: '',
            stderr: ' ! [rejected] main -> main (stale info)',
            failureReason: { version: 1 as const, code: 'git-behind' as const, source: 'git' as const }
          };
        }
      }
      return ok('');
    }
    return ok('');
  });

  const apiCall = mock.fn(forgejoApiFixture((method, apiPath) => {
    if (method === 'GET' && apiPath.includes('/pulls?state=open')) return { ok: true as const, data: [] };
    if (method === 'GET' && apiPath.includes('/pulls?state=all')) return { ok: true as const, data: [] };
    if (method === 'POST' && apiPath === '/pulls') {
      return { ok: true as const, data: { html_url: 'http://pr/2905', number: 2905 } };
    }
    return { ok: false as const };
  }));

  const result = createPr(branch, user, token, { configuration: resolveConfiguration(process.env), rootDir, apiCall, log: message => logs.push(message) });
  assert.strictEqual(result.ok, true, 'PR creation continues past the third raced lease');
  assert.strictEqual(fetchMainCalls, 4, 'each raced lease re-fetches the base');
  assert.strictEqual(basePushes.length, 4, 'each retry pushes with a fresh pinned lease');
  assert.deepEqual(
    basePushes.map(args => args.find(arg => arg.startsWith('--force-with-lease=main:'))),
    ['--force-with-lease=main:remote-race-1', '--force-with-lease=main:remote-race-2',
      '--force-with-lease=main:remote-race-3', '--force-with-lease=main:remote-race-4']
  );
  const warnings = logs.filter(line => line.includes('WARNING'));
  assert.strictEqual(warnings.length, 1, `only the completed overwrite warns, got: ${logs.join(' | ')}`);
  assert.ok(warnings[0]!.includes('remote-race-4') && warnings[0]!.includes('overwritten SHA'));
});
