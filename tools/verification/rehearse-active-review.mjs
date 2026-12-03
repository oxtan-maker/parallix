// Manual rehearsal outside test discovery. Supply the running public px path.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { initCommittedRepository } from '../../test/fixtures/git-repository.ts';

const cli = process.argv[2];
const registeredRoutes = [
  { agent: 'opencode', provider: 'openai', model: 'vendor/pinned-model' },
  { agent: 'opencode', provider: 'openai', model: 'alternate-model' },
  { agent: 'opencode', provider: 'alternate', model: 'vendor/pinned-model' },
  { agent: 'codex', provider: 'openai', model: 'vendor/pinned-model' },
];
const exactPin = process.argv.find(arg => arg.startsWith('--exact-implementer='))?.slice('--exact-implementer='.length)
  ?? (process.argv.includes('--exact-implementer') ? 'opencode:openai/vendor/pinned-model' : undefined);
const exactRoute = registeredRoutes.find(route => `${route.agent}:${route.provider}/${route.model}` === exactPin);
assert.ok(!exactPin || exactRoute, 'choose a registered rehearsal route');
const exactImplementer = exactRoute !== undefined;
const exactModel = exactRoute && (exactRoute.agent === 'opencode' ? `${exactRoute.provider}/${exactRoute.model}` : exactRoute.model);
const dirtyHandoffRepair = exactImplementer || process.argv.includes('--dirty-handoff-repair');
const aggregateIntegrationRebound = process.argv.includes('--aggregate-integration-rebound');
const integrationRebound = process.argv.includes('--integration-rebound') || aggregateIntegrationRebound;
const preferredReviewerFallback = process.argv.includes('--preferred-reviewer-fallback');
const oneReviewer = process.argv.includes('--one-reviewer');
const lostReviewerRestart = process.argv.includes('--lost-reviewer-restart');
const reviewerStartupRecovery = process.argv.includes('--reviewer-startup-recovery');
const configureReviewOpinion = process.argv.includes('--configure-review-opinion');
const reviewOpinionArgument = process.argv.indexOf('--review-opinion-file');
const reviewOpinionValue = reviewOpinionArgument >= 0 ? process.argv[reviewOpinionArgument + 1] : null;
const reviewOpinionFile = reviewOpinionArgument >= 0
  ? path.resolve(reviewOpinionValue ?? '')
  : null;
assert.ok(cli && path.isAbsolute(cli), 'supply the public px executable');
assert.ok(reviewOpinionArgument < 0 || (reviewOpinionValue && reviewOpinionFile && fs.existsSync(reviewOpinionFile)), 'supply an existing --review-opinion-file');
assert.ok(!configureReviewOpinion || reviewOpinionFile, '--configure-review-opinion requires --review-opinion-file');
const repository = path.resolve(import.meta.dirname, '../..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'px-unit-policy-rehearsal-'));
const root = path.join(scratch, 'repo');
const slug = 'task-unit-rehearsal';
const worktree = root + '-' + slug;
const countFile = path.join(scratch, 'unit-runs.jsonl');
const agent = path.join(scratch, 'opencode');
const claudeAgent = path.join(scratch, 'claude');
const env = { ...process.env, PARALLIX_HOME: path.join(scratch, 'home'),
  PRIMARY_WORKTREE: root, PARALLIX_EXECUTION_ROOT: '', PARALLIX_NO_BUBBLEWRAP: '1',
  OPENCODE_BIN: agent, FORGEJO_USER: 'custom', REHEARSAL_CLI: cli,
  REHEARSAL_STATE: scratch, REHEARSAL_COUNTS: countFile,
  PARALLIX_TEST_COVERAGE: 'true', FORCE_COLOR: '0', PARALLIX_NO_TUI: '1' };
if (dirtyHandoffRepair) env.REHEARSAL_DIRTY_HANDOFF_REPAIR = '1';
if (exactImplementer) {
  env.REHEARSAL_EXACT_IMPLEMENTER = '1';
  env.CODEX_HOME = path.join(scratch, 'codex-home');
}
if (integrationRebound) env.REHEARSAL_INTEGRATION_REBOUND = '1';
if (aggregateIntegrationRebound) env.REHEARSAL_AGGREGATE_INTEGRATION_REBOUND = '1';
for (const key of ['NODE_OPTIONS', 'NODE_V8_COVERAGE', 'PI_BIN', 'CLAUDE_BIN', 'CODEX_BIN', 'PARALLIX_AGENT_LAUNCH', 'PARALLIX_WORKFLOW_OPERATION', 'PARALLIX_WORKFLOW_GENERATION', 'PARALLIX_OPERATION_CAPTURE', 'PARALLIX_MISSION_TERMINAL', 'PARALLIX_MISSION_SOCKET']) delete env[key];
if (preferredReviewerFallback) env.CLAUDE_BIN = claudeAgent;
if (oneReviewer || exactImplementer) env.CLAUDE_BIN = claudeAgent;
if (preferredReviewerFallback || oneReviewer || exactImplementer) env.PATH = scratch + path.delimiter + env.PATH;
if (lostReviewerRestart) env.REHEARSAL_LOST_REVIEWER_RESTART = '1';
if (reviewerStartupRecovery) env.REHEARSAL_REVIEWER_STARTUP_RECOVERY = '1';
if (reviewOpinionFile) env.REHEARSAL_EXPECTED_REVIEW_OPINION_FILE = reviewOpinionFile;
const invoke = (cwd, args) => {
  const result = spawnSync(cli, args, { cwd, env, encoding: 'utf8', timeout: 120000, maxBuffer: 20 * 1024 * 1024 });
  fs.appendFileSync(path.join(scratch, 'cli.log'), 'px ' + args.join(' ') + '\n' + result.stdout + result.stderr + '\n');
  return result;
};
const run = (cwd, args) => {
  const result = invoke(cwd, args);
  assert.equal(result.status, 0, 'px ' + args.join(' ') + '\n' + result.stdout + '\n' + result.stderr);
  return result.stdout;
};
try {
  fs.mkdirSync(root);
  if (dirtyHandoffRepair && !exactImplementer) {
    const bin = path.join(scratch, 'bin');
    fs.mkdirSync(bin);
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    assert.match(realGit, /^\/[a-zA-Z0-9/_.-]+$/);
    fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh
case " $* " in
  *" rebase --show-current"*) ;;
  *" rebase "*)
    if test -f "$REHEARSAL_STATE/dirty-repaired" && ! test -f "$REHEARSAL_STATE/before-rebase"; then
      '${realGit}' log -1 --format=%s --grep='auto-commit mission artifacts before handoff' > "$REHEARSAL_STATE/before-rebase"
      '${realGit}' status --porcelain >> "$REHEARSAL_STATE/before-rebase"
      '${realGit}' show HEAD:repair-new.txt >> "$REHEARSAL_STATE/before-rebase"
    fi ;;
esac
exec '${realGit}' "$@"
`, { mode: 0o755 });
    env.PATH = bin + path.delimiter + env.PATH;
  }

  fs.writeFileSync(agent, '#!' + process.execPath + '\n' + fs.readFileSync(path.join(import.meta.dirname, 'rehearsal-agent.cjs'), 'utf8'), { mode: 0o755 });
  if (exactRoute?.agent === 'codex') { fs.copyFileSync(agent, path.join(scratch, 'codex')); }
  if (preferredReviewerFallback) {
    fs.writeFileSync(claudeAgent, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
if (process.argv.includes('--help') || process.argv.includes('--version')) { console.log('Claude Code 2.1.317'); process.exit(0); }
fs.appendFileSync(path.join(process.env.REHEARSAL_STATE, 'preferred-reviewer-launches'), 'claude\\n');
console.log(JSON.stringify({ type: 'rate_limit_event', api_error_status: 429, api_error: 'usage_limit_reached', rate_limit_info: { status: 'rejected', resetsAt: '2099-01-01T00:00:00.000Z' }, diagnostic: 'controlled disposable failure' }));
process.exit(1);
`, { mode: 0o755 });
  } else if (oneReviewer || exactImplementer) {
    fs.copyFileSync(agent, claudeAgent);
    fs.chmodSync(claudeAgent, 0o755);
  }
  const probe = [
    "const fs = require('node:fs'); const cp = require('node:child_process');",
    "const covered = process.env.PARALLIX_TEST_COVERAGE === '1';",
    "if(!covered && (process.env.PARALLIX_TEST_COVERAGE !== '0' || process.env.NODE_V8_COVERAGE || process.env.NODE_OPTIONS)) process.exit(8);",
    "const sha = cp.execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();",
    "fs.appendFileSync(process.env.REHEARSAL_COUNTS, JSON.stringify({sha,covered,value:fs.readFileSync('src/value.js','utf8').trim(),checkout:process.cwd()})+'\\n');",
    "if(process.env.REHEARSAL_DIRTY_HANDOFF_REPAIR && fs.readFileSync('src/value.js','utf8').includes('value = 1')) { console.error('repair required'); process.exit(1); }",
    "if(process.env.REHEARSAL_AGGREGATE_INTEGRATION_REBOUND && fs.existsSync(require('node:path').join(process.env.REHEARSAL_STATE,'aggregate-failures-enabled')) && fs.readFileSync('src/value.js','utf8').includes('value = 2')) { console.error('Unit requires repaired value 3'); process.exit(1); }",
    "if(covered) { fs.mkdirSync('coverage',{recursive:true}); fs.writeFileSync('coverage/.lcov-unit.info','TN:\\nSF:src/value.js\\nDA:1,1\\nLF:1\\nLH:1\\nend_of_record\\n'); }",
  ].join('\n');
  initCommittedRepository(root, {
    'config/agents.json': JSON.stringify({ steps: Object.fromEntries(['draft', 'active', 'review', 'integrate'].map(step => [step, {
      eligible: step === 'review' ? (exactRoute ? [exactRoute.agent, 'claude'] : oneReviewer ? ['claude'] : preferredReviewerFallback ? ['claude', 'custom'] : ['custom'])
        : step === 'active' && exactRoute ? [exactRoute.agent] : ['custom'],
    }])) }),
    '.gitignore': 'node_modules\ncoverage\n',
    ['backlog/tasks/' + slug + ' - Unit-rehearsal.md']: '---\nid: TASK-UNIT-REHEARSAL\ntitle: Unit rehearsal\nstatus: backlog\nassignee: []\nlabels: [ai_sdlc]\ndependencies: []\n---\n\nDisposable verification rehearsal.\n',
    'src/value.js': 'export const value = 0;\n',
    'src/remove.js': 'remove\n',
    'src/rename.js': 'rename\n',
    ...(configureReviewOpinion ? { 'prompts/review.md': fs.readFileSync(reviewOpinionFile, 'utf8') } : {}),
    'unit-probe.cjs': probe,
    'integration-probe.cjs': "const fs=require('node:fs'); if(fs.readFileSync('src/value.js','utf8').includes('value = 2')) { console.error('Integration requires repaired value 3'); process.exit(1); } fs.copyFileSync('coverage/.lcov-unit.info','coverage/.lcov-integration-ci.info');\n",
    'package.json': JSON.stringify({ type: 'module', version: '1.0.0', scripts: { build: 'node -e ""', test: 'node unit-probe.cjs' } }),
    'scripts/verify-local.sh': preferredReviewerFallback ? '#!/bin/sh\nexit 0\n' : '#!/bin/sh\nPARALLIX_TEST_COVERAGE=0 node unit-probe.cjs\n',
    'workflow.config.json': JSON.stringify({ adapters: {
      ...(configureReviewOpinion ? { prompts: { reviewOverride: 'prompts/review.md' } } : {}),
      terminal: { host: 'pipe' },
      tasks: { provider: 'backlog-md', storage: 'backlog' },
      agents: {
        models: { custom: 'stub/custom', ...(exactImplementer ? { opencode: 'stub/default', codex: 'default' } : {}) },
        runners: { custom: 'opencode' },
        ...(exactImplementer ? { routes: registeredRoutes } : {}),
      },
      missions: { baseDir: 'missions', branchPrefix: 'mission/', worktreePattern: '../<repo>-<slug>' },
      verification: { command: './scripts/verify-local.sh all', defaultArea: 'all' },
      review: { provider: 'none', tmpDir: path.join(scratch, 'review') },
      integrate: { postIntegrateCommand: 'echo hook >> "$REHEARSAL_STATE/post-squash-hooks"' },
      gates: { requirePreIntegration: true, preIntegration: [
        { key: 'unit', command: 'PARALLIX_FAST_UNIT=1 PARALLIX_TEST_COVERAGE=1 npm test -- --unit-test-headroom', order: 1 },
        { key: 'integration-ci', command: integrationRebound ? 'node integration-probe.cjs' : 'cp coverage/.lcov-unit.info coverage/.lcov-integration-ci.info', order: 2,
          ...(aggregateIntegrationRebound ? {} : { after: ['unit'] }) },
        { key: 'coverage-merge', command: 'rm -f coverage/lcov.info && node --import tsx ' + repository + '/scripts/coverage-merge.ts "$PWD/coverage/lcov.info" "$PWD/coverage/.lcov-unit.info" "$PWD/coverage/.lcov-integration-ci.info" && test -s coverage/lcov.info', order: 3, after: ['unit', 'integration-ci'] },
        { key: 'quality-gate', command: 'test -s coverage/lcov.info', order: 4, after: ['coverage-merge'] },
      ] },
    } }),
  });
  fs.chmodSync(path.join(root, 'scripts/verify-local.sh'), 0o755);
  spawnSync('git', ['add', '.'], { cwd: root });
  assert.equal(spawnSync('git', ['commit', '-m', 'install verifier'], { cwd: root }).status, 0);
  run(root, ['draft', slug, '--agent', 'custom']);

  fs.symlinkSync(path.join(repository, 'node_modules'), path.join(root, 'node_modules'));
  fs.symlinkSync(path.join(repository, 'node_modules'), path.join(worktree, 'node_modules'));
  const activeArgs = ['active', slug, '--implementer', exactPin ?? 'custom',
    ...(preferredReviewerFallback ? ['--reviewer', 'claude'] : [])];
  const activeResult = reviewerStartupRecovery ? invoke(worktree, activeArgs) : null;
  if (reviewerStartupRecovery) {
    assert.notEqual(activeResult.status, 0, 'controlled reviewer startup must stop the public active workflow');
    const stopped = JSON.parse(run(worktree, ['status', slug, '--json']));
    assert.equal(stopped.missionStatus, 'review');
    assert.deepEqual(stopped.completedSuccessCriteria, [0]);
    assert.deepEqual(stopped.checkpoints.map(checkpoint => [checkpoint.name, checkpoint.recorded]), [['CP-1', true]]);
    run(worktree, ['review', slug, '--reviewer', 'custom']);
    const recovered = JSON.parse(run(worktree, ['status', slug, '--json']));
    assert.equal(recovered.missionStatus, 'integration');
    console.log(JSON.stringify({ lifecycle: 'public-reviewer-startup-failure-recovery', invocation: `px ${activeArgs.join(' ')}`,
      implementationCriteriaAccepted: stopped.completedSuccessCriteria.length, recordedCheckpoints: stopped.checkpoints.map(checkpoint => checkpoint.name),
      failedReviewLane: stopped.missionStatus, recoveryCommand: `px review ${slug} --reviewer custom`, recoveredLane: recovered.missionStatus,
      operatorState: env.PARALLIX_HOME, disposableRepository: root }, null, 2));
  } else {
    run(worktree, activeArgs);
    const approved = JSON.parse(run(worktree, ['status', slug, '--json']));
    if (exactImplementer) { assert.equal(approved.review.phase, 'approved'); }
    else { assert.equal(approved.missionStatus, 'integration'); }
    if (oneReviewer) {
      assert.equal(approved.review.progress.requiredApprovals, 1);
      assert.equal(approved.review.progress.independentAvailable, 1);
      assert.deepEqual(approved.review.progress.selected, ['claude']);
      assert.ok(approved.review.progress.reviewers.every(reviewer => reviewer.state === 'completed'));
      const headlessStatus = run(worktree, ['status', slug]);
      assert.match(headlessStatus, /1\/1 claude.*completed/);
      assert.doesNotMatch(headlessStatus, /\x1b/);
      const headlessHistory = run(worktree, ['history', slug, 'list']);
      assert.match(headlessHistory, /reviewer claude #/);
      const history = JSON.parse(run(worktree, ['history', slug, 'list', '--json']));
      const retainedRunIds = history.map(item => item.record.runId);
      assert.ok(approved.review.progress.reviewers.every(reviewer => retainedRunIds.includes(reviewer.runId)),
        'completed status labels correlate with retained history run IDs');
      const tty = spawnSync('script', ['-q', '-e', '-c', `${cli} status ${slug}`, '/dev/null'],
        { cwd: worktree, env, encoding: 'utf8', timeout: 30000, maxBuffer: 5 * 1024 * 1024 });
      assert.equal(tty.status, 0, `TTY status capture failed: ${tty.stdout}${tty.stderr}`);
      assert.match(tty.stdout, /1\/1 claude.*completed/);
      const reviewLaunches = fs.readFileSync(path.join(scratch, 'agent-launches.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
        .filter(launch => launch.mode === 'review');
      assert.equal(reviewLaunches.length, lostReviewerRestart ? 3 : 2, 'lost reviewer is restarted once before repair and re-review');
      assert.equal(new Set(reviewLaunches.map(launch => launch.sessionID)).size, reviewLaunches.length, 'every reviewer restart uses a fresh native session');
      if (lostReviewerRestart) assert.ok(fs.existsSync(path.join(scratch, 'lost-reviewer')));
    }
  if (!oneReviewer && !preferredReviewerFallback && !exactImplementer) {
    assert.equal(approved.review.progress.mode, 'same-agent');
    assert.equal(approved.review.progress.requiredApprovals, 1);
    assert.equal(approved.review.progress.independentAvailable, 0);
    assert.deepEqual(approved.review.progress.selected, ['custom']);
    assert.match(approved.review.progress.degradedReason, /same agent reviews in a fresh context/);
    assert.ok(approved.review.progress.reviewers.every(reviewer => reviewer.state === 'completed'));
    const history = JSON.parse(run(worktree, ['history', slug, 'list', '--json']));
    assert.ok(approved.review.progress.reviewers.every(reviewer => history.some(item => item.record.runId === reviewer.runId)),
      'same-agent completed status labels correlate with retained history run IDs');
  }
  if (preferredReviewerFallback) {
    const log = fs.readFileSync(path.join(scratch, 'cli.log'), 'utf8');
    const launches = fs.readFileSync(path.join(scratch, 'agent-launches.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    const reviews = launches.filter(launch => launch.mode === 'review');
    const nonReviews = launches.filter(launch => launch.mode !== 'review');
    assert.equal(fs.readFileSync(path.join(scratch, 'preferred-reviewer-launches'), 'utf8'), 'claude\n');
    assert.match(log, /reviewer fell back from claude to custom/i);
    assert.doesNotMatch(log, /Incomplete reviewer artifact|REVIEWER_ARTIFACT_RETRY_EXHAUSTED/);
    assert.ok(approved.review?.history?.length > 0, 'status includes durable review history');
    assert.ok(approved.review.history.every(round => round.reviewer === 'custom'), JSON.stringify(approved.review.history));
    assert.equal(reviews.length, 2, 'initial and post-fix reviews each launch once');
    assert.equal(new Set(reviews.map(review => review.sessionID)).size, reviews.length, 'each reviewer receives a new native session');
    assert.ok(reviews.every(review => !review.args.includes('-s') && !review.args.includes('--continue')), JSON.stringify(reviews));
    assert.ok(reviews.every(review => review.args.includes('-m') && review.args.includes('stub/custom')), JSON.stringify(reviews));
    const expectedOpinionCount = configureReviewOpinion ? 1 : 0;
    assert.ok(reviews.every(review => review.reviewOpinionCount === expectedOpinionCount), JSON.stringify(reviews));
    assert.ok(nonReviews.every(launch => launch.reviewOpinionCount === 0),
      'repository review opinion must not reach non-review launches: ' + JSON.stringify(nonReviews));
    assert.ok(reviews.every(review => review.reviewReloadInstructionPresent && !review.priorRoundCompactionPresent), JSON.stringify(reviews));
    assert.ok(reviews.every(review => review.missionGoalPresent && review.criterionPresent), JSON.stringify(reviews));
    assert.ok(reviews.every(review => review.fullReviewArtifactPresent), JSON.stringify(reviews));
    assert.notEqual(reviews[0].promptSha256, reviews[1].promptSha256, 'post-fix review rebuilds its prompt from revised state');
    assert.equal(reviews[0].fixedResolutionPresent, false, 'initial prompt has no future resolution');
    assert.equal(reviews[1].fixedResolutionPresent, true, 'post-fix artifact carries the authoritative resolution');
    console.log(JSON.stringify({ lifecycle: 'public-review-preferred-runtime-fallback', invocation: 'px active task-unit-rehearsal --implementer custom --reviewer claude', preferredLaunches: 1, actualReviewer: 'custom', reviewerLaunches: reviews, nonReviewOpinionCounts: nonReviews.map(launch => ({ mode: launch.mode, count: launch.reviewOpinionCount })), incompleteArtifactRetries: 0, operatorState: env.PARALLIX_HOME, disposableRepository: root }, null, 2));
  } else if (dirtyHandoffRepair) {
    const observed = exactImplementer ? '' : fs.readFileSync(path.join(scratch, 'before-rebase'), 'utf8');
    if (!exactImplementer) {
      assert.equal(observed, 'workflow(' + slug + '): auto-commit mission artifacts before handoff\nuntracked repair output\n');
    }
    assert.equal(fs.readFileSync(path.join(worktree, 'src/value.js'), 'utf8'), 'export const value = 2;\n');
    assert.equal(fs.existsSync(path.join(worktree, 'src/remove.js')), false);
    assert.equal(spawnSync('git', ['show', 'HEAD:src/renamed file.js'], { cwd: worktree, encoding: 'utf8' }).stdout, 'rename\n');
    assert.equal(fs.readFileSync(path.join(root, 'src/value.js'), 'utf8'), 'export const value = 0;\n');
    const log = fs.readFileSync(path.join(scratch, 'cli.log'), 'utf8');
    assert.match(log, /Mission changes committed before (handoff|review preparation) verification and rebase\./);
    const rows = fs.readFileSync(countFile, 'utf8').trim().split('\n').map(JSON.parse);
    if (exactRoute) {
      assert.equal(approved.assignee, exactRoute.agent);
      assert.deepEqual(approved.review.progress.selected, ['claude']);
      const launches = fs.readFileSync(path.join(scratch, 'agent-launches.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
      const implementation = launches.filter(launch => launch.mode === 'execute after lock' || launch.preReviewGateRepair);
      assert.deepEqual(implementation.map(launch => launch.preReviewGateRepair), [false, true]);
      assert.deepEqual(implementation.map(({ args }) => args[args.indexOf('-m') + 1]), [exactModel, exactModel]);
      const retained = JSON.parse(run(worktree, ['history', slug, 'list', '--json']))
        .map(item => item.record).filter(record => record.family === exactRoute.agent);
      assert.deepEqual(retained.map(record => [record.runner, record.configuredModel, record.configuredProvider]), [
        [exactRoute.agent, exactModel, exactRoute.provider], [exactRoute.agent, exactModel, exactRoute.provider],
      ]);
      assert.equal(new Set(retained.map(record => record.runId)).size, 2);
      console.log(JSON.stringify({ invocation: `px ${activeArgs.join(' ')}`, implementationAndRepairModel: exactModel,
        retainedRuns: retained.map(record => record.runId), reviewer: 'claude' }));
    } else {
      console.log(JSON.stringify({ lifecycle: 'active-gate-failure-dirty-repair-autocommit-review-public-rebase', rebaseMode: 'explicit public CLI rebase before reviewer approval; provider none skips automatic pre-review rebase', beforeRebase: observed.trim().split('\n'), unitRuns: rows, status: approved.missionStatus, primaryImplementationUnchanged: true }, null, 2));
    }
  } else {
    const before = fs.readFileSync(countFile, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(before.some(row => row.covered), false);
    assert.equal(fs.existsSync(path.join(worktree, 'coverage')), false);
    assert.ok(new Set(before.map(row => row.sha)).size >= 2, 'repair changes the candidate');
    for (const sha of new Set(before.map(row => row.sha))) assert.equal(before.filter(row => row.sha === sha).length, 1);
    for (let index = 1; index < before.length; index++) {
      if (before[index].value !== before[index - 1].value) continue;
      const changed = spawnSync('git', ['diff', '--name-only', before[index - 1].sha, before[index].sha], { cwd: worktree, encoding: 'utf8' });
      console.log('Repeated source version between unit runs:', changed.stdout.trim());
    }
    for (const value of new Set(before.map(row => row.value))) {
      assert.equal(before.filter(row => row.value === value).length, 1,
        'one broad unit run per implementation/repair version; bookkeeping commits must not hide duplicate execution');
    }
    if (aggregateIntegrationRebound) fs.writeFileSync(path.join(scratch, 'aggregate-failures-enabled'), 'yes');
    run(worktree, ['integrate', slug]);
    if (integrationRebound) {
      const repaired = JSON.parse(run(worktree, ['status', slug, '--json']));
      assert.equal(repaired.missionStatus, 'integration', 'repair must receive fresh review before another integration');
      assert.ok(fs.existsSync(path.join(scratch, 'integration-repaired')), 'integration failure launched the repair agent');
      if (aggregateIntegrationRebound) {
        const aggregate = repaired.checkpoints.filter(checkpoint => checkpoint.repair?.incidentId?.startsWith('integration:'));
        assert.deepEqual(aggregate.map(checkpoint => checkpoint.repair.gateKey), ['unit', 'integration-ci']);
        assert.ok(aggregate.every(checkpoint => checkpoint.repair.verified && checkpoint.repair.exactSuccessCoverage));
      }
      run(worktree, ['integrate', slug]);
    }
    const integrated = JSON.parse(run(root, ['status', slug, '--json']));
    assert.equal(integrated.missionStatus, 'done');
    assert.equal(integrated.review.progress, null, 'closed status exposes no unavailable review action');
    assert.equal(fs.readFileSync(path.join(scratch, 'post-squash-hooks'), 'utf8').trim().split('\n').length, 1,
      'configured post-squash maintenance runs once after landing');
    const after = fs.readFileSync(countFile, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(after.filter(row => row.covered).length, aggregateIntegrationRebound ? 3 : integrationRebound ? 2 : 1,
      'the repaired integration validation must be reused on the second integration');
    assert.equal(after.filter(row => !row.covered && row.checkout === root).length, 0,
      'local publication must not introduce a post-squash unit run');
    if (integrationRebound) {
      assert.equal(after.filter(row => !row.covered && row.checkout === worktree && row.value.includes('value = 3')).length, 1,
        'integration repair receives one uncovered run across re-review and handoff');
    }
    const proofReuses = fs.readFileSync(path.join(scratch, 'proof-reuse.log'), 'utf8').trim().split('\\n').length;
    assert.ok(proofReuses >= 2, 'unchanged execute and repair probes reuse proof');
    console.log(JSON.stringify({ lifecycle: aggregateIntegrationRebound ? 'active-review-integration-two-failures-one-repair-two-checkpoints-full-rerun-review-integration'
      : integrationRebound ? 'active-review-repair-review-integration-active-repair-review-integration' : 'active-review-repair-review-integration', proofReuses, activeUnitRuns: after.filter(row => !row.covered && row.checkout === worktree),
      publicationUnitRuns: after.filter(row => !row.covered && row.checkout === root),
      integrationUnitRuns: after.filter(row => row.covered), successfulRunsPerUnchangedCandidate: 1,
      postSquashHookRuns: 1, coverageMerge: 'passed', isolatedQualityBoundary: 'passed (double; real Sonar wiring covered by owning contracts)' }, null, 2));
  }
  }
} catch (error) {
  console.error('Rehearsal log:\n' + (fs.existsSync(path.join(scratch, 'cli.log')) ? fs.readFileSync(path.join(scratch, 'cli.log'), 'utf8').slice(-18000) : ''));
  throw error;
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
  assert.equal(fs.existsSync(scratch), false, 'disposable repository and operator state are cleaned up');
}
