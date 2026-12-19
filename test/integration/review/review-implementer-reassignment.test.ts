// Public continuation boundary: reassignment, rebase, publication and independent
// review share real disposable Git/SQLite state. The model launcher, polling
// clock and provider API are controlled; HTTP transport belongs to forgejo-api tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mockModule, installModuleMocks } from '../../lib/module-mock.js';
import type { ForgejoApiResult } from '../../../src/adapters/forgejo/forgejo-types.js';
import { SqliteMissionStore } from '../../../src/adapters/sqlite/mission-store.js';
import { missionVersion } from '../../../src/application/domain-ports.js';
import { MissionLifecycleService } from '../../../src/application/mission-lifecycle-service.js';
import { agentFamily } from '../../../src/domain/agents.js';
import { startReview, changeRevision, ConfiguredReviewerEligibility, currentReviewRound, reviewStatus } from '../../../src/domain/review.js';
import { setLogger } from '../../../src/application/presentation/cli-format.js';
import { setCommandPathProbe, setLauncherHealthProbe, setWorkflowLaunchPort } from '../../../src/adapters/agents/agents.js';

const providerApi = mockModule<typeof import('../../../src/adapters/forgejo/forgejo-api.js')>(
  '../../../src/adapters/forgejo/forgejo-api.js', import.meta.url);
const providerAuth = mockModule<typeof import('../../../src/adapters/forgejo/forgejo-auth.js')>(
  '../../../src/adapters/forgejo/forgejo-auth.js', import.meta.url);
await installModuleMocks();
const { openRepairFixture, seedGit, fixturePolicyBinding } = await import('../../lib/integration-repair-fixture.js');
const { run: runCli } = await import('../../../src/composition/create-cli.js');
const { reviewVerbPorts } = await import('../../../src/composition/cli-review-verbs.js');
const { resolveConfiguration } = await import('../../../src/composition/config.js');
const { reviewDecisionCommand } = await import('../../helpers/mission-mutation-context.js');

test('continued review reroutes a colliding persisted reviewer after Claude reassignment (TASK-2784, px-0054.01)', async t => {
  // POMDP owns verification scheduling, so the fixture pins a usable policy and a passing required check;
  // the case stays about reviewer reassignment after implementer reassignment.
  const fixture = await openRepairFixture({ slug: 'task-reassignment', state: 'undecided-review',
    configuredVerification: false, verificationPolicy: fixturePolicyBinding(), gateCommand: 'true' });
  t.after(() => fixture.close());
  const { root, repo, worktree, slug, git } = fixture;
  const branch = `mission/${slug}`;
  const url = 'http://fixture/repo/pulls/739';
  const priorComment = { id: 41, body: 'Prior discussion', user: { login: 'codex' } };
  const priorReview = { id: 42, state: 'COMMENT', body: 'Prior review', user: { login: 'custom' } };
  // This contract checks continuation identity and real Git publication.
  // Repeating curl transport here adds a worker and a fork per provider read;
  // retain the provider state/mutation assertions at its existing API seam.
  const pr = { number: 739, html_url: url, state: 'open', user: { login: 'codex' },
    head: { ref: branch, sha: '' }, base: { ref: 'main' } };
  const snapshot = { pr, mutations: [] as Array<{ method: string; route: string; body: unknown }>,
    comments: [priorComment], reviews: [priorReview] };
  const respond = <T>(method: string, apiPath: string, _token?: string, body?: unknown): ForgejoApiResult<T> => {
    const route = new URL(apiPath, 'http://fixture').pathname;
    if (method !== 'GET') snapshot.mutations.push({ method, route, body });
    const data = route === '/pulls' ? [pr]
      : route === '/pulls/739' || route === `/pulls/main/${branch}` ? pr
      : route === '/pulls/739/reviews' ? snapshot.reviews
      : route === '/issues/739/comments' ? snapshot.comments : [];
    return { ok: true, data: data as T, status: 0, statusCode: 200, stderr: null, error: null };
  };
  t.mock.method(providerApi, 'forgejoApi', respond);
  t.mock.method(providerApi, 'forgejoApiAsync', async (...args: Parameters<typeof respond>) => respond(...args));
  t.mock.method(providerAuth, 'forgejoAvailable', async () => true);
  const origin = 'http://127.0.0.1:1';
  const forgejo = path.join(root, 'forgejo');
  fs.mkdirSync(path.join(forgejo, 'tokens'), { recursive: true });
  for (const user of ['codex', 'claude', 'custom', 'fixture']) fs.writeFileSync(path.join(forgejo, 'tokens', user), `${user}-token`);
  const overrides = { FORGEJO_HOME: forgejo, FORGEJO_USER: 'fixture', FORGEJO_TOKEN: 'fixture-token', FORGEJO_URL: origin, FORGEJO_REPO: 'fixture/repo', PARALLIX_TEST_NO_FORGEJO: '0' };
  const previous = Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]]));
  Object.assign(process.env, overrides);
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  const bare = path.join(root, 'review.git');
  fs.mkdirSync(bare);
  seedGit(repo, [['-C', bare, 'init', '--bare', '-b', 'main'], ['remote', 'add', 'review', bare]]);
  const configPath = path.join(worktree, 'workflow.config.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  config.adapters.review = { provider: 'forgejo', baseUrl: origin, repo: 'fixture/repo', remote: 'review' };
  fs.writeFileSync(configPath, JSON.stringify(config));
  fs.writeFileSync(path.join(worktree, 'config/agents.json'), JSON.stringify({ steps: {
    active: { eligible: ['codex', 'claude', 'custom'], selection: 'random' },
    review: { eligible: ['claude', 'custom'], selection: 'random' },
  } }));
  const taskPath = path.join(worktree, 'backlog/tasks', `${slug} - Fixture.md`);
  fs.writeFileSync(taskPath, fs.readFileSync(taskPath, 'utf8').replace('ready-for-integration', 'review').replace('[custom]', '[codex]'));
  const oldHead = seedGit(worktree, [['add', '.'], ['commit', '-qm', 'seed Codex publication'],
    ['push', '-q', 'review', branch], ['rev-parse', 'HEAD']]);
  // Advance main to force an observable rebase on continuation.
  fs.writeFileSync(path.join(repo, 'base-advance.txt'), 'new base\n');
  const baseHead = seedGit(repo, [['add', '.'], ['commit', '-qm', 'advance primary'],
    ...['codex', 'claude', 'custom', 'fixture'].map(user =>
      ['config', '--add', `url.${bare}.insteadOf`, origin.replace('http://', `http://${user}:${user}-token@`) + '/fixture/repo.git']),
    ['rev-parse', 'HEAD']]);
  const mission = await fixture.load();
  const review = startReview({ change: { kind: 'pull-request', provider: 'forgejo', id: '739', url,
    sourceBranch: branch, targetBranch: 'main' }, revision: changeRevision(oldHead) }, agentFamily('claude'), agentFamily('codex'),
    '2026-10-19T10:00:00Z', ConfiguredReviewerEligibility.fromReviewStep({ eligible: [agentFamily('claude'), agentFamily('custom')], strategy: 'random' }));
  const store = new SqliteMissionStore(fixture.database);
  await store.save({ ...mission, assignee: agentFamily('codex'), review }, missionVersion(await fixture.version()));
  const messages: string[] = [];
  const logger = setLogger({ log: message => { messages.push(String(message)); }, error: message => { messages.push(String(message)); } });
  t.after(() => { setLogger(logger); setWorkflowLaunchPort(null); setCommandPathProbe(null); setLauncherHealthProbe(null); });
  const invoke = (args: string[]) => runCli(args, { baseCwd: worktree, log: m => { messages.push(m); return m; }, error: m => { messages.push(m); return m; } });
  // The outer review enters through the public registry. Reuse the fixture's
  // open Mission authority for the agent's verdict parser and publication.
  const verdict = reviewDecisionCommand(reviewVerbPorts({
    rootDir: worktree, configuration: resolveConfiguration(process.env),
    mission: { store, lifecycle: new MissionLifecycleService(store) },
  }));
  const reviewers: string[] = [];
  let reviewedHead = '';
  setCommandPathProbe(() => '/fixture-agent');
  setLauncherHealthProbe(() => ({ ok: true as const }));
  setWorkflowLaunchPort(({ prompt, worktree: cwd }) => ({
    invocation: { command: 'fixture-agent', args: [], options: { cwd } },
    resultPromise: (async () => {
      assert.match(prompt, /^Mode: review\./m);
      const current = await fixture.load();
      const round = currentReviewRound(current.review!);
      reviewers.push(String(round.reviewer));
      reviewedHead = git(worktree, ['rev-parse', 'HEAD']);
      assert.equal(round.implementer, 'claude');
      assert.equal(round.reviewer, 'custom');
      // A production PR exposes the head sha its publication guards read;
      // keep the mock faithful so the strict revision guard can bind.
      pr.head.sha = reviewedHead;
      await verdict(['--submit-review', 'approve', '--slug', slug, '--actor', 'custom', '--message', 'Independent revision reviewed']);
      return { status: 0, stdout: '', stderr: '' };
    })(),
  }));
  const args = ['review', slug, '--implementer', 'claude'];
  // Keep the real continuation probe and its timeout, but advance its idle
  // waits without spending two seconds of this workflow case's wall budget.
  // The polling contract owns real interval/timeout assertions in review.test.
  const start = Date.now();
  const realSetTimeout = setTimeout;
  let elapsed = 0;
  const waits: number[] = [];
  const clock = t.mock.method(Date, 'now', () => start + elapsed);
  const sleeper = t.mock.method(globalThis, 'setTimeout', ((callback: (...values: unknown[]) => void, ms?: number, ...values: unknown[]) => {
    if (ms !== 1000) { return realSetTimeout(callback, ms, ...values); }
    waits.push(ms);
    return realSetTimeout(() => { elapsed += ms; callback(...values); }, 0);
  }) as typeof setTimeout);
  try {
    assert.equal(await invoke(args), 0, messages.join('\n'));
  } finally {
    sleeper.mock.restore();
    clock.mock.restore();
  }
  assert.deepEqual(waits, [1000, 1000], 'continuation still exhausts both existing-review probe intervals');
  const persisted = await fixture.load();
  assert.equal(persisted.assignee, 'claude');
  assert.equal(currentReviewRound(persisted.review!).implementer, 'claude');
  assert.deepEqual(reviewers, ['custom']);
  assert.equal(reviewStatus(persisted.review!), 'approved', messages.join('\n'));
  // Keep all four Git observations real, with one fork of the test worker.
  const [head, mergeBase, publishedHead, primaryHead] = seedGit(worktree, [
    ['rev-parse', 'HEAD'], ['merge-base', 'HEAD', 'main'],
    ['-C', bare, 'rev-parse', `refs/heads/${branch}`], ['-C', repo, 'rev-parse', 'HEAD'],
  ]).split('\n');
  assert.equal(currentReviewRound(persisted.review!).decision?.revision, reviewedHead);
  assert.notEqual(head, oldHead);
  assert.equal(mergeBase, baseHead);
  assert.equal(publishedHead, reviewedHead);
  assert.deepEqual(snapshot.pr, { number: 739, html_url: url, state: 'open', user: { login: 'codex' }, head: { ref: branch, sha: reviewedHead }, base: { ref: 'main' } });
  assert.deepEqual(snapshot.comments, [priorComment]);
  assert.deepEqual(snapshot.reviews, [priorReview]);
  assert.ok(snapshot.mutations.every(m => m.route !== '/pulls' && m.route !== '/pulls/739'), JSON.stringify(snapshot.mutations));
  assert.equal(primaryHead, baseHead);
  t.diagnostic(`px ${args.join(' ')}: PR #739 ${url}, author=codex, implementer=${persisted.assignee}, reviewer=${reviewers[0]}, approval=${reviewStatus(persisted.review!)}, published=${reviewedHead}`);
});
