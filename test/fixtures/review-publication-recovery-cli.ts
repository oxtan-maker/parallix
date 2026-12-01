/** Public-CLI publication recovery against disposable Git, SQLite and loopback Forgejo. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { SqliteDatabaseAdapter } from '../../src/adapters/sqlite/database-adapter.js';
import { clearOperatorStateCache } from '../../src/adapters/sqlite/adapter-factory.js';
import { SqliteMissionStore } from '../../src/adapters/sqlite/mission-store.js';
import { MissionLifecycleService } from '../../src/application/mission-lifecycle-service.js';
import { setLogger } from '../../src/application/presentation/cli-format.js';
import { resolveCanonicalRepositoryId } from '../../src/adapters/git/repository-identity.js';
import { agentFamily } from '../../src/domain/agents.js';
import { missionId, missionLabels } from '../../src/domain/mission.js';
import {
  beginNextReviewRound,
  changeRevision,
  ConfiguredReviewerEligibility,
  currentReviewRound,
  startReview,
} from '../../src/domain/review.js';
import { parseReviewPublication } from '../../src/adapters/review/review-publication.js';
import { reviewVerbPorts } from '../../src/composition/cli-review-verbs.js';
import { resolveConfiguration } from '../../src/composition/config.js';
import { createResolveCommand, createVerdictCommand } from '../../src/interfaces/cli/review-verbs.js';
import { fixtureMission } from './mission-builders.js';
import { seedGit } from './git-repository.js';
import { copyMigratedSchema, prepareMigratedSchema } from './migrated-database.js';
import { pxNodeArgs, type PxEntryLoader } from '../lib/px-entry.js';

export type ReviewPublicationRecoveryObservation = {
  exits: Array<number | null>;
  comments: number;
  reviews: number;
  completedPublications: number;
  uniquePublicationMarkers: number;
  usageRows: number;
  cleaned: boolean;
};

export type HistoricalReviewPublicationObservation = ReviewPublicationRecoveryObservation & {
  currentRound: number;
  currentDecision: string | null;
  currentRevisionMatches: boolean;
  currentFindingIds: string[];
  historicalReviewPosts: number;
};

export function exerciseReviewPublicationRecoveryCli(cli: PxEntryLoader): Promise<ReviewPublicationRecoveryObservation>;
export function exerciseReviewPublicationRecoveryCli(cli: PxEntryLoader,
  options: { deferHistoricalReview: true }): Promise<HistoricalReviewPublicationObservation>;
export async function exerciseReviewPublicationRecoveryCli(cli: PxEntryLoader,
  options: { deferHistoricalReview?: boolean } = {}): Promise<ReviewPublicationRecoveryObservation | HistoricalReviewPublicationObservation> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'px-review-publication-'));
  const worktree = path.join(root, 'repo');
  const base = path.join(root, 'base');
  const operatorHome = path.join(root, 'operator');
  const forgejoHome = path.join(root, 'forgejo');
  const slug = 'task-97782';
  const comments: Array<Record<string, unknown>> = [];
  const reviews: Array<Record<string, unknown>> = [];
  let interruptNextComment = true;
  let provider: http.Server | null = null;
  const database = new SqliteDatabaseAdapter();
  try {
    fs.mkdirSync(worktree, { recursive: true });
    fs.mkdirSync(operatorHome, { recursive: true });
    fs.mkdirSync(path.join(forgejoHome, 'tokens'), { recursive: true });
    fs.writeFileSync(path.join(worktree, 'payload.txt'), 'isolated publication recovery\n');
    fs.mkdirSync(path.join(worktree, 'backlog', 'tasks'), { recursive: true });
    fs.writeFileSync(path.join(worktree, 'backlog', 'tasks', `${slug} - Publication-recovery.md`), [
      '---', `id: ${slug.toUpperCase()}`, 'title: Publication recovery', 'status: review',
      'assignee: [codex]', 'labels: [ai_sdlc]', 'dependencies: []', '---', '',
      'Disposable public CLI publication recovery exercise.', '',
    ].join('\n'));
    const base = path.join(root, 'base');
    const initialRevision = seedGit(worktree, [
      ['init', '-qb', `mission/${slug}`],
      ['config', 'user.name', 'Disposable publication exercise'],
      ['config', 'user.email', 'fixture@example.invalid'],
      ['config', 'maintenance.auto', 'false'],
      ['add', '.'],
      ['commit', '-qm', 'fixture'],
      ['worktree', 'add', '-qb', 'main', base],
      ['rev-parse', 'HEAD'],
    ]);
    const pull = { number: 739, html_url: 'http://fixture/manual/repo/pulls/739', user: { login: 'codex' },
      head: { ref: `mission/${slug}`, sha: initialRevision }, base: { ref: 'main' }, state: 'open' };

    provider = http.createServer(async (request, response) => {
      let raw = '';
      for await (const chunk of request) { raw += chunk; }
      const url = new URL(request.url!, 'http://fixture');
      const api = url.pathname.replace('/api/v1/repos/manual/repo', '');
      const actor = String(request.headers.authorization ?? '').replace('token ', '').replace('-token', '') || 'unknown';
      const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
      const laterPage = Number(url.searchParams.get('page') ?? 1) > 1;
      let data: unknown = [];
      if (api === '/pulls') { data = laterPage ? [] : [pull]; }
      else if (/^\/pulls\/main\//.test(api)) { data = [pull]; }
      else if (api === '/pulls/739') { data = pull; }
      else if (api === '/issues/739/comments' && request.method === 'GET') { data = laterPage ? [] : comments; }
      else if (api === '/pulls/739/reviews' && request.method === 'GET') { data = laterPage ? [] : reviews; }
      else if (/^\/pulls\/739\/reviews\/[^/]+\/comments$/.test(api)) { data = []; }
      else if (api === '/issues/739/comments' && request.method === 'POST') {
        const record = { id: comments.length + 1, body: String(body.body ?? ''), user: { login: actor },
          created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
        comments.push(record);
        if (interruptNextComment) { interruptNextComment = false; request.socket.destroy(); return; }
        data = record;
      } else if (api === '/pulls/739/reviews' && request.method === 'POST') {
        const record = { id: reviews.length + 1, body: String(body.body ?? ''), state: String(body.event ?? ''),
          commit_id: body.commit_id ?? pull.head.sha, user: { login: actor }, submitted_at: new Date().toISOString(), dismissed: false };
        reviews.push(record);
        data = record;
      }
      response.statusCode = 200;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(data));
    });
    await new Promise<void>(resolve => provider!.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(provider.address() as import('node:net').AddressInfo).port}`;
    fs.writeFileSync(path.join(worktree, 'workflow.config.json'), JSON.stringify({ adapters: {
      review: { provider: 'forgejo', baseUrl: origin, repo: 'manual/repo', remote: 'review' },
    } }));
    const revision = seedGit(worktree, [['add', '.'], ['commit', '-qm', 'configure controlled provider'], ['rev-parse', 'HEAD']]);
    pull.head.sha = revision;
    for (const actor of ['claude', 'codex']) {
      fs.writeFileSync(path.join(forgejoHome, 'tokens', actor), `${actor}-token`);
    }

    const databasePath = path.join(operatorHome, 'parallix.db');
    await prepareMigratedSchema();
    copyMigratedSchema(databasePath);
    await database.open({ path: databasePath });
    const store = new SqliteMissionStore(database);
    const lifecycle = new MissionLifecycleService(store);
    const eligibility = ConfiguredReviewerEligibility.fromReviewStep({ eligible: [agentFamily('claude')], strategy: 'random' });
    const review = startReview({ change: { kind: 'pull-request', provider: 'forgejo', id: '739', url: pull.html_url,
      sourceBranch: `mission/${slug}`, targetBranch: 'main' }, revision: changeRevision(revision) },
    agentFamily('claude'), agentFamily('codex'), new Date().toISOString(), eligibility);
    await store.save(fixtureMission(slug, { repositoryId: resolveCanonicalRepositoryId(worktree), status: 'review', rawStatus: 'review',
      assignee: agentFamily('codex'), labels: missionLabels(['ai_sdlc']), review }), null);

    const env: NodeJS.ProcessEnv = { ...process.env, PARALLIX_HOME: operatorHome, PRIMARY_WORKTREE: base, FORGEJO_HOME: forgejoHome,
      FORGEJO_URL: origin, FORGEJO_REPO: 'manual/repo', PARALLIX_NO_TUI: '1', PARALLIX_NO_BUBBLEWRAP: '1',
      PARALLIX_TERMINAL_STATE_DIR: path.join(root, 'terminal'), PARALLIX_TERMINAL_TRANSCRIPT_DIR: path.join(root, 'transcripts') };
    delete env.FORGEJO_TOKEN;
    delete env.FORGEJO_TOKEN_FILE;
    // Native test coverage cannot attribute the prebuilt bundle back to src/.
    // Do not make these intentionally restarted CLI children emit redundant raw
    // V8 payloads into the parent test runner's scratch directory. They can
    // share an isolated compile cache because none contributes source coverage.
    delete env.NODE_V8_COVERAGE;
    delete env.NODE_DISABLE_COMPILE_CACHE;
    env.NODE_COMPILE_CACHE = path.join(root, 'node-compile-cache');
    const realCurl = process.env.PARALLIX_TEST_REAL_CURL;
    if (realCurl) {
      const curlBin = path.join(root, 'curl-bin');
      fs.mkdirSync(curlBin);
      fs.symlinkSync(realCurl, path.join(curlBin, 'curl'));
      env.PATH = `${curlBin}${path.delimiter}${env.PATH ?? ''}`;
    }
    // The historical CLI enters review and probes launchers even on a dry run.
    // Answer those probes without starting a Node launcher for each family.
    const launcherBin = path.join(root, 'launcher-bin');
    const launcher = path.join(launcherBin, 'probe-only');
    const unexpectedLaunch = path.join(root, 'unexpected-launch');
    fs.mkdirSync(launcherBin);
    fs.writeFileSync(launcher, `#!/bin/sh
case "$1" in
  --help|--version) exit 0 ;;
  *) printf '%s\\n' "$0" > "$PARALLIX_FIXTURE_UNEXPECTED_LAUNCH"; exit 1 ;;
esac
`, { mode: 0o755 });
    for (const name of ['claude', 'codex', 'opencode', 'pi', 'qwen', 'vibe']) {
      fs.symlinkSync(launcher, path.join(launcherBin, name));
    }
    env.PATH = `${launcherBin}${path.delimiter}${env.PATH ?? ''}`;
    env.PI_BIN = path.join(launcherBin, 'pi');
    env.OPENCODE_BIN = path.join(launcherBin, 'opencode');
    env.PARALLIX_FIXTURE_UNEXPECTED_LAUNCH = unexpectedLaunch;
    const recoveryPath = env.PATH ?? process.env.PATH ?? '';
    const interruptedRequest = path.join(root, 'interrupted-request.json');
    const interruptBin = path.join(root, 'interrupt-bin');
    fs.mkdirSync(interruptBin);
    fs.writeFileSync(path.join(interruptBin, 'curl'), `#!/bin/sh
method=
url=
while test "$#" -gt 0; do
  if test "$1" = -X; then shift; method="$1"; fi
  url="$1"
  shift
done
if test "$method" = POST; then
  body=$(cat)
  printf '%s\\t%s\\n' "$url" "$body" > '${interruptedRequest}'
  exit 7
fi
case "$url" in
  *issues/739/comments*|*pulls/739/reviews*) data='[]' ;;
  *pulls/739*) data='${JSON.stringify(pull)}' ;;
  *) data='[${JSON.stringify(pull)}]' ;;
esac
printf '%s\\n200' "$data"
`, { mode: 0o755 });
    for (const key of ['PARALLIX_MISSION_SOCKET', 'PARALLIX_MISSION_TERMINAL', 'PARALLIX_OPERATION_CAPTURE',
      'PARALLIX_RESOURCE_BOUNDARY', 'PARALLIX_WORKFLOW_GENERATION', 'PARALLIX_WORKFLOW_OPERATION']) { delete env[key]; }
    const run = (args: string[], childEnv = env) => new Promise<{ code: number | null; output: string }>((resolve, reject) => {
      const child = spawn(process.execPath, pxNodeArgs(cli, args, { stopPrebuiltCoverage: false }), {
        cwd: worktree, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout.on('data', chunk => { output += chunk; });
      child.stderr.on('data', chunk => { output += chunk; });
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`CLI timeout: ${args.join(' ')}`)); }, 20_000);
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', code => { clearTimeout(timer); resolve({ code, output }); });
    });
    // Only recovery needs a new process. Arrange both rounds through the
    // production verb handlers with the already-open Mission authority.
    const runInProcess = async (command: 'verdict' | 'resolve', args: string[], commandPath: string) => {
      const output: string[] = [];
      const previousPath = process.env.PATH;
      const previousCwd = process.cwd();
      const collect = (line: unknown) => { output.push(String(line)); };
      const previousLogger = setLogger({ log: collect, error: collect });
      process.env.PATH = commandPath;
      try {
        process.chdir(worktree);
        const ports = reviewVerbPorts({
          rootDir: worktree, configuration: resolveConfiguration({ ...env, PATH: commandPath }),
          mission: { store, lifecycle },
        });
        const createCommand = command === 'resolve' ? createResolveCommand : createVerdictCommand;
        await createCommand(ports)(args);
        return { code: 0, output: output.join('\n') };
      } catch (error) {
        return { code: 1, output: [...output, String(error)].join('\n') };
      } finally {
        process.chdir(previousCwd);
        setLogger(previousLogger);
        if (previousPath === undefined) { delete process.env.PATH; } else { process.env.PATH = previousPath; }
      }
    };
    const verdict = ['request-changes', '--slug', slug, '--actor', 'claude', '--finding', 'F1',
      '--summary', 'Repair the controlled fixture', '--comment', 'Changes required.'];
    const interrupted = await runInProcess('verdict', verdict, `${interruptBin}${path.delimiter}${process.env.PATH ?? ''}`);
    assert.notEqual(interrupted.code, 0, interrupted.output);
    const [acceptedUrl, acceptedBody] = fs.readFileSync(interruptedRequest, 'utf8').trim().split('\t');
    assert.match(acceptedUrl ?? '', /\/issues\/739\/comments$/);
    const accepted = JSON.parse(acceptedBody ?? '') as { body?: unknown };
    comments.push({ id: 1, body: String(accepted.body ?? ''), user: { login: 'claude' },
      created_at: new Date().toISOString(), updated_at: new Date().toISOString() });
    interruptNextComment = false;
    env.PATH = recoveryPath;
    env.PARALLIX_REVIEW_SOURCE_ROUND = '1';
    const recovered = options.deferHistoricalReview ? null : await run(['verdict', ...verdict]);
    delete env.PARALLIX_REVIEW_SOURCE_ROUND;
    if (recovered) {
      assert.equal(recovered.code, 0, recovered.output);
      assert.deepEqual([comments.length, reviews.length], [1, 1]);
    } else {
      assert.deepEqual([comments.length, reviews.length], [1, 0]);
    }

    fs.writeFileSync(path.join(worktree, 'repair.txt'), 'controlled repair\n');
    const fixedRevision = seedGit(worktree, [['add', '.'], ['commit', '-qm', 'repair'], ['rev-parse', 'HEAD']]);
    pull.head.sha = fixedRevision;
    const resolvedRequest = path.join(root, 'resolved-request.json');
    const resolvedBin = path.join(root, 'resolved-bin');
    fs.mkdirSync(resolvedBin);
    fs.writeFileSync(path.join(resolvedBin, 'curl'), `#!/bin/sh
method=
url=
while test "$#" -gt 0; do
  if test "$1" = -X; then shift; method="$1"; fi
  url="$1"
  shift
done
if test "$method" = POST; then
  body=$(cat)
  printf '%s\\t%s\\n' "$url" "$body" >> '${resolvedRequest}'
  printf '{}\\n200'
  exit 0
fi
case "$url" in
  *issues/739/comments*) data='${JSON.stringify(comments)}' ;;
  *pulls/739/reviews*) data='${JSON.stringify(reviews)}' ;;
  *pulls/739*) data='${JSON.stringify(pull)}' ;;
  *) data='[${JSON.stringify(pull)}]' ;;
esac
printf '%s\\n200' "$data"
`, { mode: 0o755 });
    const resolved = await runInProcess('resolve', ['--slug', slug, '--actor', 'codex', '--finding', 'F1',
      '--fixed', 'Controlled repair evidence', '--revision', fixedRevision],
    `${resolvedBin}${path.delimiter}${process.env.PATH ?? ''}`);
    assert.equal(resolved.code, 0, resolved.output);
    for (const [index, line] of fs.readFileSync(resolvedRequest, 'utf8').trim().split('\n').entries()) {
      const [url, body] = line.split('\t');
      assert.match(url ?? '', /\/issues\/739\/comments$/);
      const parsed = JSON.parse(body ?? '') as { body?: unknown };
      comments.push({ id: comments.length + 1, body: String(parsed.body ?? ''), user: { login: 'codex' },
        created_at: new Date(Date.now() + index).toISOString(), updated_at: new Date(Date.now() + index).toISOString() });
    }
    let loaded = await store.load(missionId(slug));
    assert.equal(loaded.kind, 'found');
    if (loaded.kind !== 'found') { throw new Error('fixture mission disappeared'); }
    const next = beginNextReviewRound(loaded.mission.review!, agentFamily('claude'), agentFamily('codex'), new Date().toISOString(), eligibility);
    await store.save({ ...loaded.mission, status: 'review', rawStatus: 'review', closedAt: null, review: next }, loaded.version);
    // Retained publication recovery has the queued reviewer's token. The dry
    // run uses a tokenless observer to avoid the subsequent idle verdict poll.
    const resumed = options.deferHistoricalReview
      ? await run(['review', slug, '--dry-run'], { ...env, FORGEJO_USER: 'fixture-observer', FORGEJO_TOKEN: '' }) : null;
    if (resumed) {
      assert.equal(resumed.code, 0, resumed.output);
      assert.match(resumed.output, /Ignoring superseded review publication for round 1; current round is 2/);
      assert.deepEqual([comments.length, reviews.length], [3, 0], 'dry-run resume retires stale recovery without provider mutation');
      assert.equal(fs.existsSync(unexpectedLaunch), false, 'dry-run resume launches no agent');
    }
    const approvedRequest = path.join(root, 'approved-request.json');
    const approvedBin = path.join(root, 'approved-bin');
    fs.mkdirSync(approvedBin);
    fs.writeFileSync(path.join(approvedBin, 'curl'), `#!/bin/sh
method=
url=
while test "$#" -gt 0; do
  if test "$1" = -X; then shift; method="$1"; fi
  url="$1"
  shift
done
if test "$method" = POST; then
  body=$(cat)
  printf '%s\\t%s\\n' "$url" "$body" >> '${approvedRequest}'
  printf '{}\\n200'
  exit 0
fi
case "$url" in
  *issues/739/comments*) data='${JSON.stringify(comments)}' ;;
  *pulls/739/reviews*) data='${JSON.stringify(reviews)}' ;;
  *pulls/739*) data='${JSON.stringify(pull)}' ;;
  *) data='[${JSON.stringify(pull)}]' ;;
esac
printf '%s\\n200' "$data"
`, { mode: 0o755 });
    const approved = await runInProcess('verdict',
      ['approve', '--slug', slug, '--actor', 'claude', '--comment', 'Repair approved.'],
      `${approvedBin}${path.delimiter}${recoveryPath}`);
    assert.equal(approved.code, 0, approved.output);
    for (const line of fs.readFileSync(approvedRequest, 'utf8').trim().split('\n')) {
      const [url, body] = line.split('\t');
      const parsed = JSON.parse(body ?? '') as Record<string, unknown>;
      if (url?.includes('/issues/739/comments')) {
        comments.push({ id: comments.length + 1, body: String(parsed.body ?? ''), user: { login: 'claude' },
          created_at: new Date().toISOString(), updated_at: new Date().toISOString() });
      } else if (url?.includes('/pulls/739/reviews')) {
        reviews.push({ id: reviews.length + 1, body: String(parsed.body ?? ''), state: String(parsed.event ?? ''),
          commit_id: parsed.commit_id ?? pull.head.sha, user: { login: 'claude' }, submitted_at: new Date().toISOString(), dismissed: false });
      }
    }
    loaded = await store.load(missionId(slug));
    assert.equal(loaded.kind, 'found');
    if (loaded.kind !== 'found') { throw new Error('approved fixture mission disappeared'); }
    assert.deepEqual([comments.length, reviews.length], options.deferHistoricalReview ? [4, 1] : [4, 2]);
    const current = currentReviewRound(loaded.mission.review!);
    const currentFindingIds = current.decision?.kind === 'changes-requested'
      ? current.decision.findings.map(finding => String(finding.id)) : [];
    assert.equal(current.number, 2);
    assert.equal(current.decision?.kind, 'approved');
    assert.equal(current.decision?.revision, fixedRevision);
    assert.deepEqual(currentFindingIds, []);
    const historicalReviewPosts = reviews.filter(entry => {
      const body = String(entry.body ?? '');
      return body.includes('round 1;') || body.includes('## F1:');
    }).length;
    if (options.deferHistoricalReview) {
      assert.equal(historicalReviewPosts, 0, 'superseded request-changes review is retired before provider mutation');
    }
    const providerEntries = [...comments, ...reviews];
    assert.ok(providerEntries.every(entry => /Review provenance: round \d+; actor (claude|codex); revision [0-9a-f]+/.test(String(entry.body))),
      JSON.stringify(providerEntries.map(entry => entry.body)));
    const markers = providerEntries.map(entry => /parallix-publication:([^ ]+) -->/.exec(String(entry.body))?.[1]);
    assert.equal(new Set(markers).size, options.deferHistoricalReview ? 5 : 6);
    const publications = loaded.mission.review!.reviewEvents.flatMap(event => {
      const publication = parseReviewPublication(event.followUpReference);
      return publication ? [publication] : [];
    });
    assert.equal(publications.length, 6);
    assert.ok(publications.every(publication => publication.state === 'completed'));
    const usage = await database.query<{ count: number }>('SELECT COUNT(*) AS count FROM usage_statistics');
    const usageRows = Number(usage[0]?.count ?? -1);
    assert.equal(usageRows, 0);
    const common = { comments: comments.length, reviews: reviews.length, completedPublications: publications.length,
      uniquePublicationMarkers: new Set(markers).size, usageRows, cleaned: true };
    return options.deferHistoricalReview
      ? { ...common, exits: [interrupted.code, resolved.code, resumed!.code, approved.code],
        currentRound: current.number, currentDecision: current.decision?.kind ?? null,
        currentRevisionMatches: current.decision?.revision === fixedRevision,
        currentFindingIds, historicalReviewPosts }
      : { ...common, exits: [interrupted.code, recovered!.code, resolved.code, approved.code] };
  } finally {
    await database.close();
    await clearOperatorStateCache();
    if (provider) { await new Promise<void>(resolve => provider!.close(() => resolve())); }
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(fs.existsSync(root), false, 'disposable CLI state is removed');
  }
}
