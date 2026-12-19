import { reviewDecisionCommand } from '../helpers/mission-mutation-context.js';
/** Public-CLI publication recovery against disposable Git, SQLite and loopback Forgejo. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import childProcess, { spawn } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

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
import { parseReviewPublication, reviewPublicationBody, reviewPublicationReference } from '../../src/adapters/review/review-publication.js';
import { reviewVerbPorts } from '../../src/composition/cli-review-verbs.js';
import { resolveConfiguration } from '../../src/composition/config.js';
import { createResolveCommand } from '../../src/interfaces/cli/review-verbs.js';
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

export type ExpiredClaimRecoveryObservation = {
  /** Exit codes of the two `px review <slug> --dry-run` resume runs. */
  exits: Array<number | null>;
  commentsAfterFirstRun: number;
  commentsAfterSecondRun: number;
  reviewsAfterFirstRun: number;
  reviewsAfterSecondRun: number;
  /** Distinct provider comments carrying the exact findings obligation marker. */
  findingsMarkerComments: number;
  /** Distinct provider reviews carrying the exact outcome obligation marker. */
  outcomeMarkerReviews: number;
  /** Provider review entries seeded as pre-accepted before the first resume. */
  reviewsSeededBeforeRuns: number;
  findingsObligationCompleted: boolean;
  outcomeObligationCompleted: boolean;
  phase: string;
  disposition: string | null;
  decisionKind: string | null;
  findingIds: string[];
  decisionRevisionPreserved: boolean;
  seededClaimWasExpired: boolean;
  cleaned: boolean;
};

type ImplementerRecoveryObservation = {
  pr: number;
  revision: string;
  stopped: string;
  retained: string;
  retried: string;
  commentAuthors: string[];
  repairLaunched: boolean;
};

export function exerciseReviewPublicationRecoveryCli(cli: PxEntryLoader,
  options: { implementerRecovery: true }): Promise<ImplementerRecoveryObservation>;
export function exerciseReviewPublicationRecoveryCli(cli: PxEntryLoader): Promise<ReviewPublicationRecoveryObservation>;
export function exerciseReviewPublicationRecoveryCli(cli: PxEntryLoader,
  options: { deferHistoricalReview: true }): Promise<HistoricalReviewPublicationObservation>;
export function exerciseReviewPublicationRecoveryCli(cli: PxEntryLoader,
  options: { expiredClaimRecovery: true }): Promise<ExpiredClaimRecoveryObservation>;
export async function exerciseReviewPublicationRecoveryCli(cli: PxEntryLoader,
  options: { deferHistoricalReview?: boolean; expiredClaimRecovery?: boolean; implementerRecovery?: boolean } = {}): Promise<ReviewPublicationRecoveryObservation | HistoricalReviewPublicationObservation | ExpiredClaimRecoveryObservation | ImplementerRecoveryObservation> {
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
    if (options.implementerRecovery) {
      fs.mkdirSync(path.join(worktree, 'config'));
      fs.writeFileSync(path.join(worktree, 'config', 'agents.json'), JSON.stringify({ steps: {
        draft: { eligible: ['codex'], selection: 'random' },
        active: { eligible: ['codex'], selection: 'random' },
        review: { eligible: ['claude'], selection: 'random' },
      } }));
    }
    const initialRevision = seedGit(worktree, [
      ['init', '-qb', `mission/${slug}`],
      ['config', 'user.name', 'Disposable publication exercise'],
      ['config', 'user.email', 'fixture@example.invalid'],
      ['config', 'maintenance.auto', 'false'],
      ['config', `branch.mission/${slug}.parallixBase`, 'main'],
      ['add', '.'],
      ['commit', '-qm', 'fixture'],
      ['worktree', 'add', '-qb', 'main', base],
      ['rev-parse', 'HEAD'],
    ]);
    if (options.implementerRecovery) {
      fs.appendFileSync(path.join(worktree, '.git', 'info', 'exclude'), '\n.workflow/\n');
    }
    const pull = { number: 739, html_url: 'http://fixture/manual/repo/pulls/739', user: { login: 'codex' },
      head: { ref: `mission/${slug}`, sha: initialRevision }, base: { ref: 'main' }, state: 'open' };

    // Both transports use the same provider state. Setup calls run in-process,
    // where synchronous curl would block the loopback server. Recovery enters
    // through the real CLI subprocess and reaches the server over HTTP.
    const respond = (method: string, url: URL, authorization: string, body: Record<string, unknown>) => {
      const api = url.pathname.replace('/api/v1/repos/manual/repo', '');
      const actor = authorization.replace('token ', '').replace('-token', '') || 'unknown';
      const laterPage = Number(url.searchParams.get('page') ?? 1) > 1;
      let data: unknown = [];
      if (api === '/pulls') { data = laterPage ? [] : [pull]; }
      else if (/^\/pulls\/main\//.test(api)) { data = [pull]; }
      else if (api === '/pulls/739') { data = pull; }
      else if (api === '/issues/739/comments' && method === 'GET') { data = laterPage ? [] : comments; }
      else if (api === '/pulls/739/reviews' && method === 'GET') { data = laterPage ? [] : reviews; }
      else if (/^\/pulls\/739\/reviews\/[^/]+\/comments$/.test(api)) { data = []; }
      else if (api === '/issues/739/comments' && method === 'POST') {
        const record = { id: comments.length + 1, body: String(body.body ?? ''), user: { login: actor },
          created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
        comments.push(record);
        if (interruptNextComment) {
          interruptNextComment = false;
          return { interrupted: true, data: record };
        }
        data = record;
      } else if (api === '/pulls/739/reviews' && method === 'POST') {
        const record = { id: reviews.length + 1, body: String(body.body ?? ''), state: String(body.event ?? ''),
          commit_id: body.commit_id ?? pull.head.sha, user: { login: actor }, submitted_at: new Date().toISOString(), dismissed: false };
        reviews.push(record);
        data = record;
      }
      return { interrupted: false, data };
    };
    provider = http.createServer(async (request, response) => {
      let raw = '';
      for await (const chunk of request) { raw += chunk; }
      const result = respond(request.method!, new URL(request.url!, 'http://fixture'),
        String(request.headers.authorization ?? ''), raw ? JSON.parse(raw) : {});
      if (result.interrupted) { request.socket.destroy(); return; }
      response.statusCode = 200;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(result.data));
    });
    await new Promise<void>(resolve => provider!.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(provider.address() as import('node:net').AddressInfo).port}`;
    fs.writeFileSync(path.join(worktree, 'workflow.config.json'), JSON.stringify({ adapters: {
      agents: { models: { custom: 'fixture', codex: 'fixture', claude: 'fixture', vibe: 'fixture', qwen: 'fixture' } },
      review: { provider: 'forgejo', baseUrl: origin, repo: 'manual/repo', remote: 'review' },
      ...(options.implementerRecovery ? { terminal: { host: 'pipe' } } : {}),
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
    const criterion = 'The controlled repair is recorded';
    await store.save(fixtureMission(slug, { repositoryId: resolveCanonicalRepositoryId(worktree), status: 'review', rawStatus: 'review',
      assignee: agentFamily('codex'), labels: missionLabels(['ai_sdlc']), review,
      ...(options.implementerRecovery ? {
        brief: { goal: criterion, why: 'Exercise comment recovery', scope: 'Disposable Git and Forgejo', outOfScope: [] },
        successCriteria: [criterion], completedSuccessCriteria: [0],
        declaredGates: ['test -s repair.txt'],
        predictedNelBucket: 'Small',
        checkpoints: [{ missionId: missionId(slug), name: 'CP-1',
          goalCheck: [{ criterion, evidence: 'repair.txt' }], nextActionText: 'Prepare independent review' }],
      } : {}),
    }), null);

    const env: NodeJS.ProcessEnv = { ...process.env, PARALLIX_HOME: operatorHome, PRIMARY_WORKTREE: base, FORGEJO_HOME: forgejoHome,
      FORGEJO_URL: origin, FORGEJO_REPO: 'manual/repo', PARALLIX_NO_TUI: '1', PARALLIX_NO_BUBBLEWRAP: '1',
      PARALLIX_TERMINAL_STATE_DIR: path.join(root, 'terminal'), PARALLIX_TERMINAL_TRANSCRIPT_DIR: path.join(root, 'transcripts') };
    delete env.FORGEJO_TOKEN;
    delete env.FORGEJO_TOKEN_FILE;
    // Native test coverage cannot attribute the prebuilt bundle back to src/.
    // Do not make these intentionally restarted CLI children emit redundant raw
    // V8 payloads into the parent test runner's scratch directory. They can
    // share an isolated compile cache because none contributes source coverage.
    if (!cli.loader) { env.NODE_V8_COVERAGE = ''; }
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
    for (const key of ['PARALLIX_MISSION_SOCKET', 'PARALLIX_MISSION_TERMINAL', 'PARALLIX_OPERATION_CAPTURE',
      'PARALLIX_RESOURCE_BOUNDARY', 'PARALLIX_WORKFLOW_GENERATION', 'PARALLIX_WORKFLOW_OPERATION',
      'PARALLIX_REVIEW_RESPONSE_ID']) { delete env[key]; }
    const run = (args: string[], childEnv = env) => new Promise<{ code: number | null; output: string }>((resolve, reject) => {
      const child = spawn(process.execPath, pxNodeArgs(cli, args, { stopPrebuiltCoverage: false }), {
        cwd: worktree, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout.on('data', chunk => { output += chunk; });
      child.stderr.on('data', chunk => { output += chunk; });
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, 20_000);
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('close', code => {
        clearTimeout(timer);
        if (timedOut) { reject(new Error(`CLI timeout: ${args.join(' ')}`)); }
        else { resolve({ code, output }); }
      });
    });
    // Only recovery needs a new process. Arrange both rounds through the
    // production verb handlers with the already-open Mission authority.
    const runInProcess = async (command: 'review' | 'resolve', args: string[]) => {
      const output: string[] = [];
      const previousCwd = process.cwd();
      const collect = (line: unknown) => { output.push(String(line)); };
      const previousLogger = setLogger({ log: collect, error: collect });
      const nativeSpawn = childProcess.spawnSync;
      childProcess.spawnSync = ((executable: string, argv: string[], settings: childProcess.SpawnSyncOptionsWithStringEncoding) => {
        if (executable !== 'curl') { return nativeSpawn(executable, argv, settings); }
        const url = new URL(argv.at(-1)!);
        assert.equal(url.origin, origin);
        assert.ok(url.pathname.startsWith('/api/v1/repos/manual/repo/'));
        const method = argv[argv.indexOf('-X') + 1];
        const authorization = argv.find(arg => arg.startsWith('Authorization: '))?.slice('Authorization: '.length) ?? '';
        const result = respond(method, url, authorization, settings.input ? JSON.parse(String(settings.input)) : {});
        const stdout = result.interrupted ? '' : JSON.stringify(result.data) + '\n200';
        return { pid: 0, output: [null, stdout, ''], stdout, stderr: '', signal: null, status: result.interrupted ? 7 : 0 };
      }) as typeof nativeSpawn;
      syncBuiltinESMExports();
      try {
        process.chdir(worktree);
        const ports = reviewVerbPorts({
          rootDir: worktree, configuration: resolveConfiguration(env), mission: { store, lifecycle },
        });
        const createCommand = command === 'resolve' ? createResolveCommand : reviewDecisionCommand;
        await createCommand(ports)(args);
        return { code: 0, output: output.join('\n') };
      } catch (error) {
        return { code: 1, output: [...output, String(error)].join('\n') };
      } finally {
        childProcess.spawnSync = nativeSpawn;
        syncBuiltinESMExports();
        process.chdir(previousCwd);
        setLogger(previousLogger);
      }
    };
    const verdict = ['--submit-review', 'request-changes', '--slug', slug, '--actor', 'claude', '--finding', 'F1',
      '--summary', 'Repair the controlled fixture', '--message', 'Changes required.'];
    if (options.implementerRecovery) {
      delete env.PARALLIX_TEST_NO_FORGEJO;
      interruptNextComment = false;
      const decision = await runInProcess('review', verdict);
      assert.equal(decision.code, 0, decision.output);
      const initialCounts = [comments.length, reviews.length];

      fs.writeFileSync(path.join(worktree, 'repair.txt'), 'controlled repair\n');
      const fixedRevision = seedGit(worktree, [['add', '.'], ['commit', '-qm', 'repair'], ['rev-parse', 'HEAD']]);
      pull.head.sha = fixedRevision;
      fs.unlinkSync(path.join(forgejoHome, 'tokens', 'codex'));
      const stopped = await run(['resolve', '--slug', slug, '--actor', 'codex', '--finding', 'F1',
        '--fixed', 'Controlled repair evidence', '--revision', fixedRevision]);
      assert.notEqual(stopped.code, 0, stopped.output);
      assert.match(stopped.output, /No Forgejo token found.*codex.*manual.*px setup-review/);
      assert.doesNotMatch(stopped.output, /undefined|cannot move to "fixing"/);
      const blocked = await run(['review', slug, '--dry-run']);
      assert.notEqual(blocked.code, 0, blocked.output);
      assert.match(blocked.output, /No Forgejo token found.*codex.*manual/);
      assert.deepEqual([comments.length, reviews.length], initialCounts);
      const retained = await run(['status', slug]);
      assert.equal(retained.code, 0, retained.output);
      assert.match(retained.output, /pending-approval/);
      assert.match(retained.output, /CHANGES_MADE/);
      assert.match(retained.output, /fixed: F1: CHANGES_MADE/);
      assert.match(retained.output, /Provider publication failed: implementer_round_summary.*px setup-review/);
      assert.ok(retained.output.includes(fixedRevision), retained.output);

      const recorded = await run(['checkpoint', 'record', '--name', 'CP-1', '--criterion', criterion,
        '--evidence', 'repair.txt', '--next', 'Prepare independent review']);
      assert.equal(recorded.code, 0, recorded.output);

      const remote = path.join(root, 'review.git');
      seedGit(worktree, [['init', '--bare', remote], ['remote', 'add', 'review', remote],
        ['push', '-q', 'review', 'main', `mission/${slug}`]]);
      // Keep authenticated publication Git traffic on the disposable local remote.
      const address = new URL(origin);
      seedGit(worktree, [
        ['config', '--add', `url.${remote}.insteadOf`, `${origin}/manual/repo.git`],
        ['config', '--add', `url.${remote}.insteadOf`, `http://manual:manual-token@${address.host}/manual/repo.git`],
      ]);
      fs.writeFileSync(path.join(forgejoHome, 'tokens', 'manual'), 'manual-token');
      const retried = await run(['review', slug]);
      assert.match(retried.output, /Review PR #739 confirmed open/);
      assert.match(retried.output, /performing review preparation/);
      const posted = comments.slice(initialCounts[0]);
      const commentAuthors = posted.map(comment => (comment.user as { login: string }).login);
      assert.deepEqual(commentAuthors, ['manual', 'manual'], retried.output);
      assert.match(String(posted[0]!.body), /Controlled repair evidence/);
      assert.match(String(posted[1]!.body), /Autonomous review disposition: CHANGES_MADE/);
      assert.equal(reviews.length, initialCounts[1]);
      assert.match(retried.output, /Round 2: launching reviewer/);
      const repairLaunched = /launching implementer|step "act-on-review"/i.test(retried.output);
      assert.equal(repairLaunched, false, retried.output);
      const settled = await store.load(missionId(slug));
      assert.equal(settled.kind, 'found');
      const finalReview = settled.mission.review!;
      assert.equal(finalReview.rounds[0]!.response?.resultingRevision, fixedRevision);
      const successor = finalReview.rounds[1]!;
      assert.equal(successor.number, 2);
      assert.equal(seedGit(worktree, [['diff', '--name-only', fixedRevision, successor.subject.revision,
        '--', '.', ':(exclude)backlog/']]), '', 're-review keeps the repaired candidate apart from Backlog bookkeeping');
      const repaired = finalReview.reviewEvents.filter(event =>
        event.eventType === 'implementer_round_summary' || event.eventType === 'implementer_disposition');
      assert.deepEqual(repaired.map(event => parseReviewPublication(event.followUpReference)?.state), ['completed', 'completed']);
      return { pr: pull.number, revision: fixedRevision, stopped: stopped.output, retained: retained.output,
        retried: retried.output, commentAuthors, repairLaunched };
    }
    const interrupted = await runInProcess('review', verdict);
    assert.notEqual(interrupted.code, 0, interrupted.output);
    assert.deepEqual([interruptNextComment, comments.length, reviews.length], [false, 1, 0],
      'the provider accepted exactly one comment before losing its response');
    env.PARALLIX_REVIEW_SOURCE_ROUND = '1';
    
    
    if (options.expiredClaimRecovery) {
      // Reproduce the incident state: Forgejo accepted the findings comment
      // (its marker is the one recorded provider comment) but the
      // acknowledgement was lost, so the durable obligation was left in
      // publishing under a claim whose 120-second lease has since expired.
      const seeded = await store.load(missionId(slug));
      assert.equal(seeded.kind, 'found');
      if (seeded.kind !== 'found') { throw new Error('fixture mission disappeared'); }
      const seededReview = seeded.mission.review!;
      const findingsEvent = seededReview.reviewEvents.find(event =>
        parseReviewPublication(event.followUpReference)?.eventType === 'reviewer_findings');
      assert.ok(findingsEvent, 'the interrupted verdict recorded the findings obligation');
      const findingsPublication = parseReviewPublication(findingsEvent!.followUpReference)!;
      const findingsIdentity: import('../../src/adapters/review/review-publication.js').ReviewPublicationIdentity = {
        slug, round: findingsPublication.round, actor: findingsPublication.actor,
        revision: findingsPublication.revision, eventType: 'reviewer_findings', target: 'comment',
        ...(findingsPublication.attempt ? { attempt: findingsPublication.attempt } : {}),
      };
      const outcomeEvent = seededReview.reviewEvents.find(event =>
        parseReviewPublication(event.followUpReference)?.eventType === 'reviewer_outcome');
      assert.ok(outcomeEvent, 'the interrupted verdict recorded the outcome obligation');
      const outcomePublication = parseReviewPublication(outcomeEvent!.followUpReference)!;
      const outcomeIdentity: import('../../src/adapters/review/review-publication.js').ReviewPublicationIdentity = {
        slug, round: outcomePublication.round, actor: outcomePublication.actor,
        revision: outcomePublication.revision, eventType: 'reviewer_outcome', target: 'review',
        ...(outcomePublication.attempt ? { attempt: outcomePublication.attempt } : {}),
      };
      const seededEvents = seededReview.reviewEvents.map(event => {
        if (event === findingsEvent) {
          return { ...event, followUpReference: reviewPublicationReference(findingsIdentity, 'publishing', null,
            { token: 'expired-lease-owner', claimedAt: new Date(Date.now() - 180_000).toISOString() }) };
        }
        if (event === outcomeEvent) {
          return { ...event, followUpReference: reviewPublicationReference(outcomeIdentity, 'publishing', null,
            { token: 'expired-lease-owner-outcome', claimedAt: new Date(Date.now() - 180_000).toISOString() }) };
        }
        return event;
      });
      await store.save({ ...seeded.mission, review: { ...seededReview, reviewEvents: seededEvents } }, seeded.version);

      // Forgejo had already accepted the formal review as well: seed the
      // provider record with the exact outcome trailer, the recorded outcome
      // and the governed commit, so both resumes settle it from evidence.
      reviews.push({
        id: reviews.length + 1,
        body: reviewPublicationBody(String(outcomeEvent!.content ?? ''), outcomeIdentity),
        state: 'REQUEST_CHANGES', commit_id: pull.head.sha,
        user: { login: outcomePublication.actor }, submitted_at: new Date().toISOString(), dismissed: false,
      });
      assert.equal(reviews.length, 1, 'the pre-accepted formal review exists exactly once on the review surface');

      const reloaded = await store.load(missionId(slug));
      assert.equal(reloaded.kind, 'found');
      if (reloaded.kind !== 'found') { throw new Error('fixture mission disappeared after seeding'); }
      const seededNow = parseReviewPublication(reloaded.mission.review!.reviewEvents
        .find(event => parseReviewPublication(event.followUpReference)?.eventType === 'reviewer_findings')!
        .followUpReference);
      assert.ok(seededNow && seededNow.state === 'publishing' && seededNow.claim === 'expired-lease-owner',
        'the findings obligation is publishing under an expired foreign claim');
      const seededAt = Date.parse(seededNow.claimedAt ?? '');
      const seededClaimWasExpired = Number.isFinite(seededAt) && Date.now() - seededAt > 120_000;
      assert.ok(seededClaimWasExpired, 'the seeded claim lease is past the 120-second policy');

      const seededOutcome = parseReviewPublication(reloaded.mission.review!.reviewEvents
        .find(event => parseReviewPublication(event.followUpReference)?.eventType === 'reviewer_outcome')!
        .followUpReference);
      assert.ok(seededOutcome && seededOutcome.state === 'publishing'
        && seededOutcome.claim === 'expired-lease-owner-outcome',
      'the outcome obligation is publishing under an expired foreign claim');
      const seededOutcomeAt = Date.parse(seededOutcome.claimedAt ?? '');
      assert.ok(Number.isFinite(seededOutcomeAt) && Date.now() - seededOutcomeAt > 120_000,
        'the seeded outcome claim lease is past the 120-second policy');
      const reviewsSeededBeforeRuns = reviews.length;

      const markerFor = (key: string, body: unknown) => String(body ?? '').includes(`parallix-publication:${key}`);
      assert.equal(comments.filter(comment => markerFor(findingsPublication.key, comment.body)).length, 1,
        'the accepted findings marker exists exactly once on the comment surface');

      // Exercise the review-loop resume twice through the real CLI.
      const first = await run(['review', slug, '--dry-run']);
      assert.equal(first.code, 0, first.output);
      const commentsAfterFirstRun = comments.length;
      const reviewsAfterFirstRun = reviews.length;
      const second = await run(['review', slug, '--dry-run']);
      assert.equal(second.code, 0, second.output);
      const commentsAfterSecondRun = comments.length;
      const reviewsAfterSecondRun = reviews.length;

      const final = await store.load(missionId(slug));
      assert.equal(final.kind, 'found');
      if (final.kind !== 'found') { throw new Error('fixture mission disappeared after recovery'); }
      const publications = final.mission.review!.reviewEvents.flatMap(event => {
        const publication = parseReviewPublication(event.followUpReference);
        return publication ? [publication] : [];
      });
      const findingsObligation = publications.find(publication => publication.key === findingsPublication.key)!;
      const outcomeObligation = publications.find(publication =>
        publication.eventType === 'reviewer_outcome' && publication.revision === findingsPublication.revision)!;
      assert.ok(findingsObligation, 'the findings obligation is durable');
      assert.ok(outcomeObligation, 'the outcome obligation is durable');

      const round = currentReviewRound(final.mission.review!);
      const result: ExpiredClaimRecoveryObservation = {
        exits: [first.code, second.code],
        commentsAfterFirstRun,
        commentsAfterSecondRun,
        reviewsAfterFirstRun,
        reviewsAfterSecondRun,
        findingsMarkerComments: comments.filter(comment => markerFor(findingsPublication.key, comment.body)).length,
        outcomeMarkerReviews: reviews.filter(review => markerFor(outcomeObligation.key, review.body)).length,
        reviewsSeededBeforeRuns,
        findingsObligationCompleted: findingsObligation.state === 'completed',
        outcomeObligationCompleted: outcomeObligation.state === 'completed',
        phase: round.phase,
        disposition: round.disposition,
        decisionKind: round.decision?.kind ?? null,
        findingIds: round.decision?.kind === 'changes-requested'
          ? round.decision.findings.map(finding => String(finding.id)) : [],
        decisionRevisionPreserved: round.decision?.revision === findingsPublication.revision,
        seededClaimWasExpired,
        cleaned: true,
      };

      await database.close();
      await clearOperatorStateCache();
      if (provider) { await new Promise<void>(resolve => provider!.close(() => resolve())); }
      fs.rmSync(root, { recursive: true, force: true });
      assert.equal(fs.existsSync(root), false, 'disposable CLI state is removed');
      return result;
    }

    const recovered = options.deferHistoricalReview ? null : await run(['review', ...verdict]);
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
    const resolved = await runInProcess('resolve', ['--slug', slug, '--actor', 'codex', '--finding', 'F1',
      '--fixed', 'Controlled repair evidence', '--revision', fixedRevision]);
    assert.equal(resolved.code, 0, resolved.output);
    assert.deepEqual([comments.length, reviews.length], options.deferHistoricalReview ? [3, 0] : [3, 1]);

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
    const approved = await runInProcess('review',
      ['--submit-review', 'approve', '--slug', slug, '--actor', 'claude', '--message', 'Repair approved.']);
    assert.equal(approved.code, 0, approved.output);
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
