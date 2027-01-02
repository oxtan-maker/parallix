// TASK-2525.03 — focused configuration coverage for the shared
// coverage-plus-SonarQube command wired into the GitHub required workflow and
// the repository-owned pre-integration gate plan. Hermetic: reads repo config
// from disk and injects the scanner spawn; no Docker, no real SonarQube server,
// no committed token.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
// Source analysis reads no coverage report. GitHub and the local pre-integration
// gate both reach the single `npm run sonar` entrypoint (ADR 0060).

function escaped(source: string): RegExp {
  return new RegExp(source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
}

test('task-2525.03: GitHub runs no coverage pass and Sonar uses the single shared entrypoint', () => {
  const workflow = fs.readFileSync(path.join(repoRoot, '.github/workflows/ci-required.yml'), 'utf8');
  const config = JSON.parse(fs.readFileSync(path.join(repoRoot, 'workflow.config.json'), 'utf8'));
  const preIntegration = config.adapters.gates.preIntegration as Array<{ key: string, command: string }>;

  // No test run exists to feed the scanner with coverage.
  assert.doesNotMatch(workflow, /coverage:merge|test:coverage|PARALLIX_TEST_COVERAGE/, 'ci-required.yml runs no coverage pass');

  // `npm run sonar` is the single SonarQube Cloud entrypoint shared by GitHub and
  // the local pre-integration gate (ADR 0060).
  assert.match(workflow, /npm run sonar/, 'ci-required.yml reaches the shared npm run sonar entrypoint');
  assert.ok(
    preIntegration.some((gate) => /npm run sonar/.test(gate.command)),
    'workflow.config.json preIntegration reaches the shared npm run sonar entrypoint',
  );
});

test('task-2525.03: GitHub workflow sources SONAR_TOKEN only from environment secrets', () => {
  const workflow = fs.readFileSync(path.join(repoRoot, '.github/workflows/ci-required.yml'), 'utf8');

  // Secrets arrive through the GitHub secrets context, never a literal value,
  // set at the job level so the trusted-run guard can read them.
  assert.match(workflow, /SONAR_TOKEN:\s*\$\{\{\s*secrets\.SONAR_TOKEN\s*\}\}/);

  // The Cloud host is repository configuration (sonar-project.properties), not
  // a secret: SONAR_TOKEN is the only credential the workflow requires.
  assert.doesNotMatch(workflow, /SONAR_HOST_URL/);

  // The step guard branches on the event/repodata context, not the secrets
  // context: GitHub Actions rejects `secrets` in a step-level if: conditional,
  // so asserting it would lock in an expression GitHub refuses to validate.
  // Trusted runs (push + same-repo PRs) run SonarQube; untrusted fork PRs skip.
  assert.match(
    workflow,
    /github\.event\.pull_request\.head\.repo\.full_name\s*==\s*github\.repository/,
    'runs on same-repo pull requests',
  );
  assert.doesNotMatch(
    workflow,
    /if:\s*\$\{\{\s*secrets\./,
    'step if: must not reference the secrets context',
  );

  // On trusted runs a missing token fails the job clearly (mandatory gate).
  assert.match(
    workflow,
    /SONAR_TOKEN environment secret is not configured/,
    'trusted runs fail clearly when the token is missing',
  );

  // No literal token value is committed to the workflow.
  assert.doesNotMatch(workflow, /SONAR_TOKEN:\s*['"][A-Za-z0-9_\-]{12,}['"]/);
});

test('task-2525.03: GitHub workflow waits for the quality gate and publishes it to the job summary', () => {
  const workflow = fs.readFileSync(path.join(repoRoot, '.github/workflows/ci-required.yml'), 'utf8');

  // The scanner waits for the gate (sonar-project.properties); a failed gate
  // exits non-zero and fails the required job. The result is published for both
  // pass and fail outcomes.
  assert.match(workflow, /Publish SonarQube quality gate result/);
  assert.match(workflow, /GITHUB_STEP_SUMMARY/);
  // TASK-2566: the scan streams to the Actions log while still writing the
  // summary log; pipefail keeps a failed scanner exit fail-closed through the
  // tee pipeline (the old '> log 2>&1' redirect hid the failure from the log).
  assert.doesNotMatch(workflow, escaped('npm run sonar > "$GITHUB_WORKSPACE/sonar-quality-gate.log" 2>&1'));
  assert.match(workflow, /set -o pipefail/);
  assert.match(workflow, escaped('npm run sonar 2>&1 | tee "$GITHUB_WORKSPACE/sonar-quality-gate.log"'));
});

// Extracts the run: | body of a workflow step for execution.
function workflowStepRunBody(workflow: string, stepName: string): string {
  const lines = workflow.split('\n');
  const start = lines.findIndex((line) => line.includes(`- name: ${stepName}`));
  assert.ok(start >= 0, `step '${stepName}' is present`);
  const runStart = lines.findIndex((line, i) => i > start && line.trim() === 'run: |');
  assert.ok(runStart > start, 'the step uses a run: | block');
  const body: string[] = [];
  for (let i = runStart + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '' || line.startsWith('          ')) { body.push(line.replace(/^          /, '')); }
    else { break; }
  }
  return body.join('\n');
}

test('Dependabot verification keeps credential-free checks and fails closed on a missing Sonar token (TASK-2676)', () => {
  const workflow = fs.readFileSync(path.join(repoRoot, '.github/workflows/ci-required.yml'), 'utf8');
  const guard = "if: github.event_name == 'push' || github.event.pull_request.head.repo.full_name == github.repository";
  for (const name of ['Ensure SONAR_TOKEN configured (trusted runs only)', 'Run mandatory SonarQube quality gate']) {
    const step = workflow.split(`- name: ${name}`)[1]?.split('\n      - name:')[0];
    assert.ok(step, `${name} exists`);
    assert.ok(step.includes(guard), `${name} retains the same trust boundary`);
    assert.match(step, /SONAR_TOKEN:\s*\$\{\{ secrets\.SONAR_TOKEN \}\}/);
    assert.doesNotMatch(step, /continue-on-error|dependabot\[bot\]/, 'no bot-specific quality-gate bypass');
  }
  const checks = workflow.slice(workflow.indexOf('- name: Run static analysis gate'),
    workflow.indexOf('- name: Ensure SONAR_TOKEN configured'));
  assert.match(checks, /npm run test:ci/);
  assert.doesNotMatch(checks, /^\s*(?:SONAR_TOKEN|if):/m, 'CI-safe checks run without credentials or actor guards');
  assert.doesNotMatch(workflow, /pull_request_target:/, 'PR code never runs with a privileged event');

  // Dependabot events can only resolve Dependabot secrets, not Actions secrets.
  // Execute the actual prerequisite with an absent token; do not claim a scan
  // passed just because the credential-free test population passes.
  const run = workflowStepRunBody(workflow, 'Ensure SONAR_TOKEN configured (trusted runs only)');
  const result = spawnSync('bash', ['-e', '-c', run], {
    encoding: 'utf8', env: { ...process.env, SONAR_TOKEN: '' },
  });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /SONAR_TOKEN environment secret is not configured/);
});

test('task-2566: the Sonar step pipe preserves a non-zero exit and writes the summary log', () => {
  const workflow = fs.readFileSync(path.join(repoRoot, '.github/workflows/ci-required.yml'), 'utf8');
  const run = workflowStepRunBody(workflow, 'Run mandatory SonarQube quality gate');

  assert.match(run, /set -o pipefail/, 'the pipeline must set pipefail');
  assert.match(run, /npm run sonar 2>&1 \| tee "\$GITHUB_WORKSPACE\/sonar-quality-gate\.log"/, 'the scanner streams through tee into the summary log');
  assert.doesNotMatch(run, /SONAR_TOKEN/, 'the step body must never echo the token');

  // Execute the exact step body against a stubbed npm: a failing scanner must
  // fail the step and still write the summary log; a passing one must pass.
  for (const [status, marker] of [[1, 'QUALITY GATE STATUS: FAILED'], [0, 'QUALITY GATE STATUS: PASSED']] as const) {
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-2566-sonar-step-'));
    try {
      fs.mkdirSync(path.join(workdir, 'bin'));
      fs.writeFileSync(path.join(workdir, 'bin', 'npm'), `#!/bin/sh\necho "${marker}"\nexit ${status}\n`, { mode: 0o755 });
      const result = spawnSync('bash', ['-c', run], {
        cwd: workdir,
        encoding: 'utf8',
        env: { ...process.env, GITHUB_WORKSPACE: workdir, PATH: `${path.join(workdir, 'bin')}${path.delimiter}${process.env.PATH}` },
      });
      assert.equal(result.status, status, `scanner exit ${status} must surface as the step exit through the tee pipeline`);
      assert.match(fs.readFileSync(path.join(workdir, 'sonar-quality-gate.log'), 'utf8'), new RegExp(marker), 'the streamed output is saved for the job summary');
    } finally {
      fs.rmSync(workdir, { recursive: true, force: true });
    }
  }
});

test('hosted summary separates an upstream verification failure from a scanner outcome and a fork skip', () => {
  const workflow = fs.readFileSync(path.join(repoRoot, '.github/workflows/ci-required.yml'), 'utf8');
  const run = workflowStepRunBody(workflow, 'Publish SonarQube quality gate result');
  const cases = [
    { name: 'scanner ran and failed', log: 'ERROR: Not authorized', trusted: 'true', status: 'failure', expected: /```[\s\S]*ERROR: Not authorized/, rejected: /Not reached|Skipped/ },
    { name: 'upstream step failed on a trusted run', log: null, trusted: 'true', status: 'failure', scan: 'skipped', expected: /Not reached: an earlier verification step failed/, rejected: /untrusted fork/ },
    { name: 'superseded run cancelled before a log exists', log: null, trusted: 'true', status: 'cancelled', expected: /Cancelled before the scan/, rejected: /Not reached|untrusted fork/ },
    { name: 'scan attempted but the log is unreadable', log: null, trusted: 'true', status: 'failure', scan: 'failure', expected: /scan step ran \(outcome: failure\) but no readable log/, rejected: /Not reached|untrusted fork/ },
    { name: 'fork pull request', log: null, trusted: 'false', status: 'success', expected: /Skipped: untrusted fork pull request/, rejected: /Not reached/ },
  ];
  for (const item of cases) {
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'hosted-summary-'));
    try {
      const summary = path.join(workdir, 'summary.md');
      if (item.log) fs.writeFileSync(path.join(workdir, 'sonar-quality-gate.log'), `${item.log}\n`);
      const result = spawnSync('bash', ['-e', '-c', run], {
        encoding: 'utf8',
        env: { ...process.env, GITHUB_WORKSPACE: workdir, GITHUB_STEP_SUMMARY: summary, JOB_STATUS: item.status, TRUSTED_RUN: item.trusted, SCAN_OUTCOME: item.scan ?? 'success' },
      });
      assert.equal(result.status, 0, `${item.name}: the summary step never fails the job`);
      const text = fs.readFileSync(summary, 'utf8');
      assert.match(text, /## SonarQube quality gate/);
      assert.match(text, item.expected, item.name);
      assert.doesNotMatch(text, item.rejected, item.name);
    } finally {
      fs.rmSync(workdir, { recursive: true, force: true });
    }
  }
});

test('trusted github-publish push reaches the scanner through the real npm run sonar entrypoint with scripted scanner', () => {
  const workflow = fs.readFileSync(path.join(repoRoot, '.github/workflows/ci-required.yml'), 'utf8');
  const stepRun = workflowStepRunBody(workflow, 'Run mandatory SonarQube quality gate');
  const summaryRun = workflowStepRunBody(workflow, 'Publish SonarQube quality gate result');
  const cases = [
    { name: 'passing gate', token: 'dummy', exit: 0, status: 0, verdict: 'QUALITY GATE STATUS: PASSED' },
    { name: 'rejected gate or scanner error', token: 'dummy', exit: 1, status: 1, verdict: 'QUALITY GATE STATUS: FAILED' },
    { name: 'missing trusted token', token: '', exit: 0, status: 1, verdict: '' },
  ];
  for (const item of cases) {
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'sonar-entrypoint-'));
    try {
      fs.mkdirSync(path.join(workdir, 'node_modules', '.bin'), { recursive: true });
      fs.copyFileSync(path.join(repoRoot, 'sonar-project.properties'), path.join(workdir, 'sonar-project.properties'));
      fs.copyFileSync(path.join(repoRoot, 'package.json'), path.join(workdir, 'package.json'));
      fs.mkdirSync(path.join(workdir, 'scripts'));
      fs.copyFileSync(path.join(repoRoot, 'scripts', 'sonar-local.ts'), path.join(workdir, 'scripts', 'sonar-local.ts'));
      const argsFile = path.join(workdir, 'args.txt');
      fs.writeFileSync(path.join(workdir, 'node_modules', '.bin', 'sonar-scanner'),
        `#!/bin/sh\nprintf '%s\\n' "$@" > "${argsFile}"\n[ "$GITHUB_REF" = refs/heads/github-publish/abc ] && [ "$GITHUB_REF_NAME" = github-publish/abc ] && [ "$GITHUB_ACTIONS" = true ] || { echo "scanner received wrong ref: $GITHUB_REF $GITHUB_REF_NAME" >&2; exit 3; }\necho "${item.verdict}"\nexit ${item.exit}\n`, { mode: 0o755 });
      const summary = path.join(workdir, 'summary.md');
      const env = {
        ...process.env, GITHUB_ACTIONS: 'true', GITHUB_REF: 'refs/heads/github-publish/abc', GITHUB_REF_NAME: 'github-publish/abc',
        SONAR_TOKEN: item.token, GITHUB_WORKSPACE: workdir, GITHUB_STEP_SUMMARY: summary, TRUSTED_RUN: 'true', SCAN_OUTCOME: item.status === 0 ? 'success' : 'failure',
        JOB_STATUS: item.status === 0 ? 'success' : 'failure',
        PATH: `${path.join(repoRoot, 'node_modules', '.bin')}${path.delimiter}${process.env.PATH}`,
      };
      const result = spawnSync('bash', ['-e', '-c', stepRun], { cwd: workdir, encoding: 'utf8', env });
      assert.equal(result.status, item.status, `${item.name}: npm run sonar exit surfaces through tee: ${result.stdout}${result.stderr}`);
      spawnSync('bash', ['-e', '-c', summaryRun], { cwd: workdir, encoding: 'utf8', env });
      const text = fs.readFileSync(summary, 'utf8');
      if (!item.token) {
        assert.match(text, /SONAR_TOKEN is not set/); assert.equal(fs.existsSync(argsFile), false, 'no scan without a token'); continue;
      }
      assert.match(text, new RegExp(item.verdict), 'the scanner verdict reaches the job summary');
      const args = fs.readFileSync(argsFile, 'utf8');
      assert.match(args, /-Dsonar\.projectKey=parallix/);
      assert.doesNotMatch(args, /sonar\.branch\.name|sonar\.branch\.target|lcov|qualitygate\.wait=false/, 'Actions derives identity; gate is awaited; no coverage');
    } finally {
      fs.rmSync(workdir, { recursive: true, force: true });
    }
  }
});

test('task-2525.03: scanner configuration preserves the recorded legacy baseline and rejects new-code regressions', () => {
  const props = fs.readFileSync(path.join(repoRoot, 'sonar-project.properties'), 'utf8');
  const workflow = fs.readFileSync(path.join(repoRoot, '.github/workflows/ci-required.yml'), 'utf8');

  // One Cloud project for every branch (ADR 0060), and the gate rejects
  // new-code regressions.
  assert.match(props, /sonar\.projectKey=parallix/);
  assert.match(props, /sonar\.host\.url=https:\/\/sonarcloud\.io/);
  assert.match(props, /sonar\.organization=oxtan-maker/);
  assert.match(props, /sonar\.qualitygate\.wait=true/);

  // The analysis consumes no LCOV, so no coverage condition can block it from
  // this repository's side.
  assert.doesNotMatch(workflow, /lcov/i, 'ci-required.yml produces no LCOV');
  assert.doesNotMatch(props, /lcov/i, 'the scanner reads no LCOV');

  // No rule is disabled, suppressed, or lowered to lower the baseline. The
  // existing sonar.exclusions entry scopes build/node_modules/coverage out of
  // analysis (legitimate scope), which is distinct from suppressing findings.
  assert.doesNotMatch(props, /sonar\.comments|sonar\.issue\.effective|@sonar|@SuppressWarnings/);
});

test('task-2525.05: analysis context identifies local branches, GitHub branches, and pull requests', async () => {
  const { resolveSonarContext, isMissionBranch } = await import('../../../scripts/sonar-local.js');
  const saved = Object.fromEntries(['GITHUB_ACTIONS', 'GITHUB_REF', 'GITHUB_REF_NAME'].map((key) => [key, process.env[key]]));
  try {
    delete process.env.GITHUB_ACTIONS;
    delete process.env.GITHUB_REF;
    delete process.env.GITHUB_REF_NAME;
    const localRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'sonar-scope-'));
    try {
      execFileSync('git', ['init', '-b', 'candidate'], { cwd: localRepo });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: localRepo });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: localRepo });
      execFileSync('git', ['commit', '--allow-empty', '-m', 'initial'], { cwd: localRepo });
      assert.deepEqual(resolveSonarContext(localRepo), { kind: 'local-branch', branch: 'candidate' });
    } finally {
      fs.rmSync(localRepo, { recursive: true, force: true });
    }

    process.env.GITHUB_ACTIONS = 'true';
    process.env.GITHUB_REF = 'refs/pull/123/merge';
    assert.deepEqual(resolveSonarContext(repoRoot), { kind: 'github-pull-request', pullRequest: '123' });

    process.env.GITHUB_REF = 'refs/heads/main';
    process.env.GITHUB_REF_NAME = 'candidate';
    assert.deepEqual(resolveSonarContext(repoRoot), { kind: 'github-branch', branch: 'candidate' });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  // Mission identity is positive and driven by the configured prefix:
  // mission/* is a mission; publication refs and other branches are not.
  assert.equal(isMissionBranch(repoRoot, 'mission/task-2550'), true);
  assert.equal(isMissionBranch(repoRoot, 'github-publish/4be2630651c7c26e02c1c0f07192926f855b54a0'), false);
  assert.equal(isMissionBranch(repoRoot, 'main'), false);
  assert.equal(isMissionBranch(repoRoot, 'experiment/foo'), false);
});

test('task-2525.03: scanner uses an environment SONAR_TOKEN for trusted CI runs', async () => {
  const { runSonar } = await import('../../../scripts/sonar-local.js');
  const previous = process.env.SONAR_TOKEN;
  let captured: { command: string, args: string[], token?: string } = { command: '', args: [] };

  process.env.SONAR_TOKEN = 'ci-environment-token';
  try {
    runSonar({
      spawn: ((command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
        captured = { command: String(command), args, token: options.env.SONAR_TOKEN };
        return { stdout: '', stderr: '', signal: null,  status: 0 } as ReturnType<typeof import('node:child_process').spawnSync>;
      }) as typeof import('node:child_process').spawnSync,
    });
  } finally {
    if (previous === undefined) delete process.env.SONAR_TOKEN;
    else process.env.SONAR_TOKEN = previous;
  }

  assert.equal(path.basename(captured.command), 'sonar-scanner');
  assert.deepEqual(captured.args.slice(0, 3), [
    '-Dsonar.host.url=https://sonarcloud.io',
    '-Dsonar.organization=oxtan-maker',
    '-Dsonar.projectKey=parallix',
  ]);
  assert.equal(captured.token, 'ci-environment-token', 'trusted CI runs must pass the environment token to the scanner');
});
