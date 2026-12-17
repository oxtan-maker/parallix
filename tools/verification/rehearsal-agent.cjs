// Deterministic disposable-repository agent for the manual CLI rehearsal.
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const crypto = require('node:crypto');
const runner = path.basename(process.argv[1]);
const family = runner === 'claude' ? 'claude' : 'custom';
const prompt = process.argv.includes('--help') || process.argv.includes('--version') ? '' : fs.readFileSync(0, 'utf8');
if (process.argv.includes('--help') || process.argv.includes('--version')) {
  console.log(family === 'claude' ? 'Claude Code 2.1.317' : 'run --format json');
  process.exit(0);
}
const slug = 'task-unit-rehearsal';
const expectedReviewOpinion = process.env.REHEARSAL_EXPECTED_REVIEW_OPINION_FILE
  ? fs.readFileSync(process.env.REHEARSAL_EXPECTED_REVIEW_OPINION_FILE, 'utf8').trimEnd()
  : '';
const launchLog = path.join(process.env.REHEARSAL_STATE, 'agent-launches.jsonl');
const priorLaunches = fs.existsSync(launchLog) ? fs.readFileSync(launchLog, 'utf8').trim().split('\n').filter(Boolean).length : 0;
const sessionID = `ses_unit_rehearsal_${priorLaunches + 1}`;
const mode = /^Mode: ([^.]+)\./m.exec(prompt)?.[1] || 'unknown';
const fullReviewArtifactPath = /"fullReviewArtifact":\s*"([^"]+)"/.exec(prompt)?.[1] || null;
const fullReviewArtifact = fullReviewArtifactPath && fs.existsSync(fullReviewArtifactPath)
  ? fs.readFileSync(fullReviewArtifactPath, 'utf8')
  : '';
fs.appendFileSync(launchLog, JSON.stringify({
  mode,
  args: process.argv.slice(2),
  preReviewGateRepair: prompt.includes('PRE-REVIEW GATE FAILURE'),
  sessionID,
  promptSha256: crypto.createHash('sha256').update(prompt).digest('hex'),
  reviewOpinionCount: expectedReviewOpinion ? prompt.split(expectedReviewOpinion).length - 1 : 0,
  reviewReloadInstructionPresent: /before beginning this review round reload the locked mission goal and scope/i.test(prompt),
  priorRoundCompactionPresent: prompt.includes('compact the prior-round working context'),
  missionGoalPresent: prompt.includes('Rehearse units through public CLI'),
  criterionPresent: prompt.includes('The disposable lifecycle reaches integration'),
  priorFindingPresent: prompt.includes('repair-value'),
  fullReviewArtifactPresent: Boolean(fullReviewArtifact),
  fixedResolutionPresent: fullReviewArtifact.includes('repair-value')
    && (fullReviewArtifact.includes('value is now 2') || fullReviewArtifact.includes('CHANGES_MADE')),
}) + '\n');
function px(args) {
  const result = cp.spawnSync(process.env.REHEARSAL_CLI, args, { cwd: process.cwd(), env: process.env, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(args.join(' ') + '\n' + result.stdout + result.stderr);
  if (result.stdout.includes('reused successful')) {
    fs.appendFileSync(path.join(process.env.REHEARSAL_STATE, 'proof-reuse.log'), 'reused\\n');
  }
  return result.stdout;
}
function version() { return String(JSON.parse(px(['status', slug, '--json'])).version); }
function write(args) { return px([...args, '--slug', slug, '--expected-version', version()]); }
function commit(message) {
  for (const args of [['add', '.'], ['commit', '-m', message]]) {
    const result = cp.spawnSync('git', args, { encoding: 'utf8' });
    if (result.status !== 0) throw new Error(result.stdout + result.stderr);
  }
}
if (/^Mode: draft\./m.test(prompt) || /Mission Slug:/m.test(prompt)) {
  write(['goal', 'set', '--goal', 'Rehearse units through public CLI', '--why', 'Observe exact candidate counts']);
  write(['scope', 'set', '--scope', 'Disposable active review repair integration', '--out-of-scope', 'Publishing and real agents']);
  write(['criterion', 'add', '--text', 'The disposable lifecycle reaches integration']);
  write(['gate', 'add', '--command', './scripts/verify-local.sh all']);
  write(['checkpoint', 'plan', '--name', 'CP-1', '--text', 'Verify the candidate']);
  write(['nel', 'set', '--predicted', 'Small']);
}
if (/^Mode: execute after lock\./m.test(prompt)) {
  fs.writeFileSync('src/value.js', 'export const value = 1;\n');
  write(['checkpoint', 'record', '--name', 'CP-1', '--criterion', 'The disposable lifecycle reaches integration',
    '--evidence', 'src/value.js: initial candidate', '--next', 'Review the candidate']);
  write(['mission', 'mark-complete', '--all']);
  commit('candidate');
  if (!process.env.REHEARSAL_DIRTY_HANDOFF_REPAIR) { px(['verify', 'all']); px(['verify', 'all']); }
}
if (process.env.REHEARSAL_DIRTY_HANDOFF_REPAIR && prompt.includes('PRE-REVIEW GATE FAILURE')) {
  fs.writeFileSync('src/value.js', 'export const value = 2;\n');
  fs.writeFileSync('repair-new.txt', 'untracked repair output\n');
  if (fs.existsSync('src/remove.js')) cp.execFileSync('git', ['rm', 'src/remove.js']);
  if (fs.existsSync('src/rename.js')) cp.execFileSync('git', ['mv', 'src/rename.js', 'src/renamed file.js']);
  fs.writeFileSync(path.join(process.env.REHEARSAL_STATE, 'dirty-repaired'), 'yes');
  const state = JSON.parse(px(['status', slug, '--json']));
  const checkpoint = state.checkpoints.find(item => item.repair && !item.repair.verified);
  if (checkpoint) write(['checkpoint', 'record', '--name', checkpoint.name, '--criterion', 'The disposable lifecycle reaches integration', '--evidence', 'src/value.js: fixed gate failure; repair-new.txt: untracked output', '--next', 'Verify and rebase the repaired candidate']);
  // Force a real rebase after repair without changing the primary source file.
  if (!process.env.REHEARSAL_EXACT_IMPLEMENTER && !fs.existsSync(path.join(process.env.PRIMARY_WORKTREE, 'parallel.txt'))) {
  fs.writeFileSync(path.join(process.env.PRIMARY_WORKTREE, 'parallel.txt'), 'parallel work\n');
  cp.execFileSync('git', ['-C', process.env.PRIMARY_WORKTREE, 'add', 'parallel.txt']);
  cp.execFileSync('git', ['-C', process.env.PRIMARY_WORKTREE, 'commit', '-m', 'parallel main advance']);
  }
}
if (/^Mode: act-on-review\./m.test(prompt)) {
  fs.writeFileSync('src/value.js', 'export const value = 2;\n');
  write(['resolve', '--actor', 'custom', '--finding', 'repair-value', '--fixed', 'src/value.js: value is now 2']);
  commit('repair value');
  px(['verify', 'all']); px(['verify', 'all']);
}
if (process.env.REHEARSAL_INTEGRATION_REBOUND === '1' && prompt.includes('The integration gate (not the review gate) failed')) {
  const state = JSON.parse(px(['status', slug, '--json']));
  if (state.missionStatus !== 'active') throw new Error('integration repair must run in active');
  const checkpoints = state.checkpoints.filter(item => item.repair && !item.repair.verified);
  if (!checkpoints.length) throw new Error('integration repair must have an authorized checkpoint');
  if (process.env.REHEARSAL_AGGREGATE_INTEGRATION_REBOUND === '1') {
    const gates = checkpoints.map(item => item.repair.gateKey);
    if (gates.join(',') !== 'unit,integration-ci') throw new Error('expected unit and integration-ci checkpoints before repair launch: ' + gates.join(','));
  }
  fs.writeFileSync('src/value.js', 'export const value = 3;\n');
  cp.execFileSync('npm', ['test', '--', '--unit-test-headroom'], {
    env: { ...process.env, PARALLIX_TEST_COVERAGE: '1' }, stdio: 'inherit',
  });
  cp.execFileSync(process.execPath, ['integration-probe.cjs'], { stdio: 'inherit' });
  for (const checkpoint of checkpoints) {
    write(['checkpoint', 'record', '--name', checkpoint.name,
      '--criterion', 'The disposable lifecycle reaches integration',
      '--evidence', `src/value.js: repaired value 3 for ${checkpoint.repair.gateKey || checkpoint.repair.command}; focused check: node integration-probe.cjs`,
      '--next', 'Revalidate integration gates and obtain fresh independent review']);
  }
  commit('repair integration value');
  px(['verify', 'all']); px(['verify', 'all']);
  fs.writeFileSync(path.join(process.env.REHEARSAL_STATE, 'integration-repaired'), 'repaired');
}
if (/^Mode: review\./m.test(prompt)) {
  if (process.env.REHEARSAL_DIRTY_HANDOFF_REPAIR && !process.env.REHEARSAL_EXACT_IMPLEMENTER) px(['rebase', slug]);
  px(['verify', 'all']);
  const startupFailureMarker = path.join(process.env.REHEARSAL_STATE, 'reviewer-startup-failed');
  if (process.env.REHEARSAL_REVIEWER_STARTUP_RECOVERY === '1' && !fs.existsSync(startupFailureMarker)) {
    fs.writeFileSync(startupFailureMarker, sessionID);
    console.error('controlled reviewer startup failure');
    process.exit(23);
  }
  const lostMarker = path.join(process.env.REHEARSAL_STATE, 'lost-reviewer');
  if (process.env.REHEARSAL_LOST_REVIEWER_RESTART === '1' && !fs.existsSync(lostMarker)) {
    fs.writeFileSync(lostMarker, sessionID);
  } else {
  const marker = path.join(process.env.REHEARSAL_STATE, 'reviewed');
  if (!fs.existsSync(marker) && !process.env.REHEARSAL_DIRTY_HANDOFF_REPAIR) {
    fs.writeFileSync(marker, 'first review');
    write(['review', '--submit-review', 'request-changes', '--actor', family, '--finding', 'repair-value', '--summary', 'Set value to 2', '--location', 'src/value.js']);
  } else {
    write(['review', '--submit-review', 'approve', '--actor', family, '--message', 'Repaired value and exact unit proof verified']);
  }
  }
}
if (family === 'claude') {
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionID }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'complete', session_id: sessionID }));
} else {
  console.log(JSON.stringify({ sessionID }));
}
