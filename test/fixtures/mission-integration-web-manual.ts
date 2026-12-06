/** Disposable public web integration observation (TASK-2777). Run with npx tsx. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, fork } from 'node:child_process';
import { createRequire } from 'node:module';
import { chromium } from 'playwright-core';
import { resolveConfiguration, resolveProcessConfiguration } from '../../src/composition/config.js';
import { createProductionApplicationServices } from '../../src/composition/application-services.js';
import { composeWorkflowOperations, runWorkflowWorker } from '../../src/composition/workflow-operations.js';
import { createWebHost } from '../../src/interfaces/web/host.js';
import { loadWebAssets } from '../../src/adapters/web/asset-store.js';
import { SqliteDatabaseAdapter } from '../../src/adapters/sqlite/database-adapter.js';
import { SqliteMigrationRunner, loadDefaultMigrations } from '../../src/adapters/sqlite/migration-runner.js';
import { SqliteMissionStore } from '../../src/adapters/sqlite/mission-store.js';
import { SqliteWorkflowOperationStore } from '../../src/adapters/sqlite/workflow-operation-store.js';
import { fixtureMission } from './mission-builders.js';
import { resolveCanonicalRepositoryId } from '../../src/adapters/git/repository-identity.js';
import { applyReviewerCommand, startReview, changeRevision, ConfiguredReviewerEligibility } from '../../src/domain/review.js';
import { missionId, missionLabels } from '../../src/domain/mission.js';
import { agentFamily } from '../../src/domain/agents.js';
import { createIntegrationVerificationEvidencePort } from '../../src/adapters/verification/integration-verification-proof.js';
async function until(check: () => Promise<boolean>, description: string, timeout: number) {
  const deadline = Date.now() + timeout;
  while (!await check()) {
    if (Date.now() > deadline) { throw new Error(description); }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

const source = import.meta.filename;
const tsx = createRequire(import.meta.url).resolve('tsx');
const cli = { command: process.execPath, args: ['--import', tsx, source] };
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
if (process.argv[2]?.startsWith('--workflow-')) {
  process.exitCode = await runWorkflowWorker(process.argv[3], process.argv[4], resolveProcessConfiguration(), process.argv[2] === '--workflow-execute');
} else if (process.argv[2] === '--host') {
  const root = process.cwd();
  const configuration = resolveProcessConfiguration();
  const graph = await createProductionApplicationServices(root, undefined, { configuration });
  const owned = await composeWorkflowOperations(root, configuration, graph.presentationCapabilities!.commandController,
    path.join(process.env.PARALLIX_HOME!, 'parallix.db'), async () => 'codex', { cli, observe: false });
  const host = createWebHost({
    assets: loadWebAssets(process.argv[3]),
    buildProjection: () => graph.presentationCapabilities!.boardProjection.build(),
    commandDispatcher: () => owned.service,
  });
  process.send?.({ ...await host.start(), cwd: process.cwd() });
  process.on('message', () => process.send?.({ cwd: process.cwd() }));
  process.once('disconnect', () => { void (async () => { await host.close(); await owned.close(); await graph.operatorState.close(); })(); });
} else {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'px-web-landing-')));
  const root = path.join(parent, 'repo');
  const home = path.join(parent, 'operator');
  const slug = 'task-97779';
  const worktree = `${root}-${slug}`;
  const gateMarker = path.join(parent, 'integration-started-a-gate');
  const gate = { key: 'manual-proof', command: `touch ${gateMarker}`, order: 0 };
  const database = new SqliteDatabaseAdapter();
  let child: ReturnType<typeof fork> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    fs.mkdirSync(root); fs.mkdirSync(home);
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.name', 'Disposable Operator'); git(root, 'config', 'user.email', 'operator@example.invalid');
    fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({ adapters: { review: { provider: 'none' }, terminal: { host: 'pipe', whenUnavailable: 'fallback' }, verification: { command: 'git diff --check', defaultArea: 'all', integrationCoverage: { command: 'git diff --check', checks: { all: [gate.key] } } }, gates: { preIntegration: [gate] } } }));
    fs.writeFileSync(path.join(root, 'README.md'), 'Disposable integration repository\n');
    git(root, 'add', '.'); git(root, 'commit', '-qm', 'base');
    for (const remote of ['origin', 'review']) {
      const bare = path.join(parent, `${remote}.git`); fs.mkdirSync(bare); git(bare, 'init', '--bare', '-q', '-b', 'main');
      git(root, 'remote', 'add', remote, bare); git(root, 'push', '-q', remote, 'main');
    }
    git(root, 'worktree', 'add', '-qb', `mission/${slug}`, worktree);
    fs.mkdirSync(path.join(worktree, 'backlog/tasks'), { recursive: true });
    fs.writeFileSync(path.join(worktree, `backlog/tasks/${slug} - Disposable.md`), `---\nid: TASK-97779\ntitle: Disposable\nstatus: review\nlabels: [user_value]\n---\n`);
    fs.writeFileSync(path.join(worktree, 'payload.txt'), 'landed from the web\n');
    git(worktree, 'add', '.'); git(worktree, 'commit', '-qm', 'feat: disposable web payload');
    const revision = git(worktree, 'rev-parse', 'HEAD');
    const verificationConfiguration = resolveConfiguration({ ...process.env, PARALLIX_HOME: home, PRIMARY_WORKTREE: root });
    const recorded = await createIntegrationVerificationEvidencePort(verificationConfiguration).start(worktree, [gate], {
      missionId: missionId(slug), operatorInvocation: false,
    });
    assert.ok(recorded); recorded.complete([{ ...gate, exitCode: 0 }], 'passed');
    const reviewer = agentFamily('claude');
    const review = applyReviewerCommand(startReview({ change: { kind: 'local-branch', sourceBranch: `mission/${slug}`, targetBranch: 'main' },
      revision: changeRevision(revision) }, reviewer, agentFamily('codex'), new Date().toISOString(),
      ConfiguredReviewerEligibility.fromReviewStep({ eligible: [reviewer], strategy: 'random' })),
    { type: 'approve', revision: changeRevision(revision), decidedAt: new Date().toISOString(), comment: null, source: { kind: 'local' } });
    await database.open({ path: path.join(home, 'parallix.db') });
    await new SqliteMigrationRunner(database).applyPending(loadDefaultMigrations());
    const store = new SqliteMissionStore(database);
    const repositoryId = resolveCanonicalRepositoryId(root);
    await store.save(fixtureMission(slug, { repositoryId, status: 'review', labels: missionLabels(['user_value']), assignee: agentFamily('codex'),
      brief: { goal: 'Land disposable payload', why: 'Observe public web integration', scope: 'payload', outOfScope: ['operator state'] }, review }), null);
    child = fork(source, ['--host', path.resolve('build/web')], { cwd: root, execArgv: ['--import', tsx],
      env: { PATH: process.env.PATH, HOME: parent, PARALLIX_HOME: home, PRIMARY_WORKTREE: root, PARALLIX_NO_TUI: '1', DEBUG: '1' }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    child.stdout?.on('data', chunk => process.stdout.write(chunk)); child.stderr?.on('data', chunk => process.stderr.write(chunk));
    const info = await new Promise<{ origin: string; cwd: string }>((resolve, reject) => { child!.once('message', message => resolve(message as never)); child!.once('exit', code => reject(new Error(`Host exited ${code}`))); });
    assert.equal(info.cwd, root); assert.equal(git(root, 'branch', '--show-current'), 'main');
    browser = await chromium.launch({ args: ['--disable-extensions'], executablePath: '/usr/bin/chromium', headless: true });
    const page = await browser.newPage(); await page.goto(info.origin);
    const admitted = await page.evaluate(async missionId => {
      const csrf = document.querySelector<HTMLMetaElement>('meta[name="px-csrf"]')!.content;
      const response = await fetch('/api/commands', { method: 'POST', headers: { 'content-type': 'application/json', 'x-px-csrf': csrf },
        body: JSON.stringify({ kind: 'integrate:merge', missionId, missionStatusAtRequest: 'review', requestKey: crypto.randomUUID() }) });
      return { status: response.status, body: await response.json() };
    }, slug);
    console.log('ADMISSION', JSON.stringify(admitted)); assert.equal(admitted.status, 202);
    let operation: { phase: string; reason?: string };
    await until(async () => {
      operation = await page.evaluate(async url => (await (await fetch(url)).json()).operation, admitted.body.value.statusUrl);
      return ['completed', 'failed', 'blocked', 'stopped'].includes(operation.phase);
    }, 'local web landing', 60_000);
    console.log('OUTCOME', JSON.stringify(operation!));
    if (operation!.phase !== 'completed') {
      const history = execFileSync(process.execPath, [path.resolve('build/px.mjs'), 'history', slug, 'search', slug], { cwd: root, encoding: 'utf8',
        env: { PATH: process.env.PATH, HOME: parent, PARALLIX_HOME: home, PRIMARY_WORKTREE: root, PARALLIX_NO_TUI: '1' } });
      console.error(history);
    }
    assert.equal(operation!.phase, 'completed');
    const operationRecord = await new SqliteWorkflowOperationStore(database, repositoryId).get(admitted.body.value.operationId);
    assert.equal(operationRecord?.actor, 'board', 'the authenticated Board actor survives durable admission');
    const after = await new Promise<{ cwd: string }>(resolve => { child!.once('message', message => resolve(message as never)); child!.send('cwd'); });
    assert.equal(after.cwd, info.cwd);
    assert.equal(fs.readFileSync(path.join(root, 'payload.txt'), 'utf8'), 'landed from the web\n');
    const loaded = await store.load(missionId(slug)); assert.equal(loaded.kind, 'found');
    if (loaded.kind === 'found') { assert.equal(loaded.mission.status, 'done'); assert.ok(loaded.mission.closedAt); }
    const actionRows = await database.query<{ event_data: string }>(
      "SELECT event_data FROM operational_history WHERE event_type = 'review.action-started'",
    );
    const humanActions = actionRows.map(row => JSON.parse(row.event_data) as { missionId?: string; action?: string })
      .filter(row => row.missionId === slug && row.action === 'human');
    assert.equal(humanActions.length, 1, 'the web integration records one human approval action');
    assert.equal(fs.existsSync(gateMarker), false, 'web integration consumes the recorded tests without starting the configured gate');

    const consoleSlug = 'task-97780';
    const consoleWorktree = `${root}-${consoleSlug}`;
    git(root, 'worktree', 'add', '-qb', `mission/${consoleSlug}`, consoleWorktree);
    fs.mkdirSync(path.join(consoleWorktree, 'backlog/tasks'), { recursive: true });
    fs.writeFileSync(path.join(consoleWorktree, `backlog/tasks/${consoleSlug} - Disposable.md`), `---\nid: TASK-97780\ntitle: Console disposable\nstatus: review\nlabels: [user_value]\n---\n`);
    fs.writeFileSync(path.join(consoleWorktree, 'console-payload.txt'), 'landed from the console\n');
    git(consoleWorktree, 'add', '.'); git(consoleWorktree, 'commit', '-qm', 'feat: disposable console payload');
    const consoleRevision = git(consoleWorktree, 'rev-parse', 'HEAD');
    const consoleRun = await createIntegrationVerificationEvidencePort(verificationConfiguration).start(consoleWorktree, [gate], {
      missionId: missionId(consoleSlug), operatorInvocation: false,
    });
    assert.ok(consoleRun); consoleRun.complete([{ ...gate, exitCode: 0 }], 'passed');
    const consoleReview = applyReviewerCommand(startReview({ change: { kind: 'local-branch', sourceBranch: `mission/${consoleSlug}`, targetBranch: 'main' },
      revision: changeRevision(consoleRevision) }, reviewer, agentFamily('codex'), new Date().toISOString(),
      ConfiguredReviewerEligibility.fromReviewStep({ eligible: [reviewer], strategy: 'random' })),
    { type: 'approve', revision: changeRevision(consoleRevision), decidedAt: new Date().toISOString(), comment: null, source: { kind: 'local' } });
    await store.save(fixtureMission(consoleSlug, { repositoryId: resolveCanonicalRepositoryId(root), status: 'review', labels: missionLabels(['user_value']), assignee: agentFamily('codex'),
      brief: { goal: 'Land disposable console payload', why: 'Observe public console integration', scope: 'payload', outOfScope: ['operator state'] }, review: consoleReview }), null);
    execFileSync(process.execPath, [path.resolve('build/px.mjs'), 'integrate', consoleSlug], { cwd: root, encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: parent, PARALLIX_HOME: home, PRIMARY_WORKTREE: root, PARALLIX_NO_TUI: '1' } });
    const consoleLoaded = await store.load(missionId(consoleSlug)); assert.equal(consoleLoaded.kind, 'found');
    if (consoleLoaded.kind === 'found') { assert.equal(consoleLoaded.mission.status, 'done'); assert.ok(consoleLoaded.mission.closedAt); }
    const allActions = await database.query<{ event_data: string }>(
      "SELECT event_data FROM operational_history WHERE event_type = 'review.action-started'",
    );
    const consoleHumanActions = allActions.map(row => JSON.parse(row.event_data) as { missionId?: string; action?: string })
      .filter(row => row.missionId === consoleSlug && row.action === 'human');
    assert.equal(consoleHumanActions.length, 1, 'the console integration records one human approval action');
    assert.equal(fs.existsSync(gateMarker), false, 'console integration consumes the recorded tests without starting the configured gate');
    assert.equal(fs.readFileSync(path.join(root, 'console-payload.txt'), 'utf8'), 'landed from the console\n');
    console.log(JSON.stringify({ result: 'PASS', hostBranch: git(root, 'branch', '--show-current'), cwdBefore: info.cwd, cwdAfter: after.cwd, landedCommit: git(root, 'rev-parse', 'HEAD'), web: { payload: 'landed from the web', closed: true, humanApprovalActions: humanActions.length, gateStarts: 0, missionWorktreeRemoved: !fs.existsSync(worktree) }, console: { payload: 'landed from the console', closed: true, humanApprovalActions: consoleHumanActions.length, gateStarts: 0, missionWorktreeRemoved: !fs.existsSync(consoleWorktree) }, remotes: ['disposable origin', 'disposable review'], interface: 'Chromium authenticated POST plus public px integrate command', limitation: 'Local mode; no real Forgejo or paid models' }));
  } finally {
    await browser?.close(); child?.disconnect();
    if (child && child.exitCode === null) { await new Promise<void>(resolve => { const timer = setTimeout(() => { child!.kill('SIGKILL'); resolve(); }, 5000); child!.once('exit', () => { clearTimeout(timer); resolve(); }); }); }
    await database.close(); fs.rmSync(parent, { recursive: true, force: true });
  }
}
