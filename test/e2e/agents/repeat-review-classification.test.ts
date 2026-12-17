import { configureMissionWriteAuthorization } from '../../../src/application/ports/mission-write-authorization.js';
import { assertClassifierReviewSource } from '../../../src/domain/classifier-review.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { run } from '../../../src/composition/create-cli.js';
import { createMissionApplicationServices } from '../../../src/composition/application-services.js';
import { createDecisionPort } from '../../../src/composition/decision.js';
import { resolveConfiguration } from '../../../src/composition/config.js';
import { missionId } from '../../../src/domain/mission.js';
import { agentFamily } from '../../../src/domain/agents.js';
import { clearOperatorStateCache } from '../../../src/adapters/sqlite/adapter-factory.js';
import { setCommandPathProbe, setLauncherHealthProbe, setWorkflowLaunchPort } from '../../../src/adapters/agents/agents.js';
import { fakeLifecycleAgent, retainLifecycleFixtureOperation } from '../../fixtures/e2e-lifecycle-fake-agent.js';
import { isolatedForgejo } from '../../fixtures/isolated-forgejo.js';
import { createTempRootRegistry } from '../../../src/adapters/verification/temp-root-registry.js';
import { childCpuUsageModule } from '../../lib/child-cpu-usage.js';
import { reviewJoinPolicyArtifact } from '../../unit/application/verification-policy/policy-artifact.fixture.js';
import { readIntegrationGateRun } from '../../../src/adapters/verification/integration-verification-proof.js';
import { resolveCanonicalRepositoryId } from '../../../src/adapters/git/repository-identity.js';
import { verificationEquivalentRevision } from '../../../src/adapters/git/revision-equivalence.js';

function record(value: unknown): Record<string, unknown> {
  assert.ok(value && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}
function records(value: unknown): Record<string, unknown>[] {
  assert.ok(Array.isArray(value));
  return value.map(record);
}

// Owns live classifier lifecycle: real CLI, Git, SQLite, gate failure, Forgejo
// publication and Jev model. Deterministic drafting/implementation use the same
// fake-agent boundary as mission-lifecycle; no model result is fabricated.
test('live Jev clears a repeat review before a retained test repair (TASK-2667 regression)', { timeout: 240_000 }, async t => {
  await classifierLifecycle(t, 1, false);
});

test('recorded pinned panel satisfies a one-general-reviewer re-review through public px review (PX-0078.01)', { timeout: 240_000 }, async t => {
  await classifierLifecycle(t, 1);
});

test('recorded pinned panel joins one of two general reviewers through public px review (PX-0078.01)', { timeout: 240_000 }, async t => {
  await classifierLifecycle(t, 2);
});

async function classifierLifecycle(t: TestContext, generalReviewers: 1 | 2, recorded = true) {
  if (!recorded) { assert.equal((await createDecisionPort(resolveConfiguration(process.env).decision).available()).status, 'available', 'A configured live Jev provider is required'); }
  const sourceRoot = fileURLToPath(new URL('../../../', import.meta.url));
  const { waitedChildCpuUs } = createRequire(import.meta.url)(childCpuUsageModule(sourceRoot, process.execPath)) as { waitedChildCpuUs(): number };
  const cpuUs = () => {
    const own = process.cpuUsage(); return own.user + own.system + waitedChildCpuUs();
  };
  const startedCpu = cpuUs();
  const { default: frozen } = await import('../../fixtures/review-classification/frozen-panel-regressions.json', { with: { type: 'json' } });
  const sample = frozen.restoredCases[0];
  const registry = createTempRootRegistry();
  const root = registry.register(fs.mkdtempSync(path.join(os.tmpdir(), 'parallix-classifier-lifecycle-')));
  process.once('exit', registry.cleanup);
  const previousEnv = { ...process.env };
  const previousFetch = globalThis.fetch;
  let recordedCalls = 0;
  const previousCwd = process.cwd();
  const home = path.join(root, 'operator-state');
  const repo = path.join(root, 'repo');
  const slug = 'task-9001';
  const worktree = path.join(root, `repo-${slug}`);
  const transcript: string[] = [];
  let provider: Awaited<ReturnType<typeof isolatedForgejo>> | undefined;
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 15_000 }).trim();
  const write = (file: string, body: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, body);
  };
  const readDb = (sql: string) => {
    const db = new DatabaseSync(path.join(home, 'parallix.db'), { readOnly: true });
    try { return db.prepare(sql).all(); } finally { db.close(); }
  };
  async function px(cwd: string, args: string[]) {
    process.chdir(cwd);
    const lines: string[] = [];
    const stdout = process.stdout.write;
    const stderr = process.stderr.write;
    const capture = (original: typeof stdout): typeof stdout => (chunk: string | Uint8Array, encoding?: BufferEncoding | ((_error?: Error | null) => void), callback?: (_error?: Error | null) => void) => {
      if (typeof chunk !== 'string') {
        return typeof encoding === 'function'
          ? original.call(process.stdout, chunk, undefined, encoding)
          : original.call(process.stdout, chunk, encoding, callback);
      }
      lines.push(chunk); return true;
    };
    process.stdout.write = capture(stdout); process.stderr.write = capture(stderr);
    const reportExit = (code: number) => {
      fs.writeSync(2, `px ${args.join(' ')} exited the test worker (${code})\n${lines.join('\n')}\n`);
    };
    process.prependOnceListener('exit', reportExit);
    let status: number;
    try {
      status = await run(args, { baseCwd: cwd, log: line => { lines.push(line); return ''; }, error: line => { lines.push(line); return ''; } });
    } finally {
      process.removeListener('exit', reportExit);
      process.stdout.write = stdout; process.stderr.write = stderr;
    }
    transcript.push(`px ${args.join(' ')} => ${status}`, ...lines);
    const output = lines.join('\n');
    assert.equal(status, 0, output);
    return output;
  }
  t.after(async () => {
    configureMissionWriteAuthorization(null);
    globalThis.fetch = previousFetch;
    process.chdir(previousCwd);
    setWorkflowLaunchPort(null); setCommandPathProbe(null); setLauncherHealthProbe(null);
    try { await clearOperatorStateCache(); }
    finally {
      provider?.cleanup();
      for (const key of Object.keys(process.env)) { if (!(key in previousEnv)) { delete process.env[key]; } }
      Object.assign(process.env, previousEnv);
      process.removeListener('exit', registry.cleanup);
      registry.cleanup();
    }
  });
  t.after(() => {
    const usedMs = (cpuUs() - startedCpu) / 1000;
    // After the scheduler rebase, complete repair and closeout took 28.33s and
    // 29.97s CPU with recorded provider responses, including waited children.
    // The live limit leaves 13% above that peak.
    const limitMs = recorded ? 17_000 : 34_000;
    t.diagnostic(`Lifecycle CPU including waited children: ${usedMs.toFixed(0)} ms; case budget: ${limitMs} ms.`);
    assert.ok(usedMs <= limitMs, `Lifecycle CPU budget exceeded: ${usedMs} ms`);
  });
  try {
    process.env.PARALLIX_HOME = home;
    process.env.FORGEJO_HOME = path.join(root, 'forgejo');
    process.env.PRIMARY_WORKTREE = repo;
    process.env.PARALLIX_NO_BUBBLEWRAP = '1';
    process.env.PARALLIX_JEV_REVIEW = 'on';
    if (recorded) {
      process.env.JEV_CODE_PROVIDER = 'openrouter';
      process.env.OPENROUTER_API_KEY = 'isolated-recorded-response';
      process.env.TYPESAFE_DEFAULT_MODEL = 'typesafe/jev-1.13-20260917';
      delete process.env.TYPESAFE_BASE_URL;
      globalThis.fetch = async (input, init) => {
        if (String(input) === 'https://openrouter.ai/api/v1/systemone') {
          const request = JSON.parse(String(init!.body));
          assert.equal(request.model, 'typesafe/jev-1.13-20260917');
          const member = sample.members[recordedCalls++];
          assert.ok(member, 'exactly the three pinned responses are consumed');
          return new Response(member.rawResponse, { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return previousFetch(input, init);
      };
    }
    process.env.FORGEJO_USER = 'human';
    provider = await isolatedForgejo(process.env.FORGEJO_HOME);
    for (const reviewer of ['claude', ...(generalReviewers === 2 ? ['codex'] : [])]) {
      await provider.api('POST', '/admin/users', { username: reviewer, password: 'isolated-lifecycle-password', email: `${reviewer}@example.test`, must_change_password: false });
      const token = record(await provider.api('POST', `/users/${reviewer}/tokens`, { name: 'isolated-review', scopes: ['all'] }, reviewer));
      write(path.join(process.env.FORGEJO_HOME!, `tokens/${reviewer}`), String(token.sha1));
      await provider.api('PUT', `/repos/human/probe/collaborators/${reviewer}`, { permission: 'write' });
    }
    process.env.FORGEJO_URL = provider.baseUrl;
    process.env.FORGEJO_REPO = 'human/probe';
    process.env.FORGEJO_AUTHORIZED_APPROVER = 'human';
    const hooksPath = path.join(root, 'empty-hooks');
    // The disposable clone and its linked worktree are removed at teardown.
    // Avoid spawning automatic Git maintenance after their commits and fetches.
    git(root, 'clone', '--config', `core.hooksPath=${hooksPath}`, '--config', 'maintenance.auto=false',
      '--branch', 'main', '--origin', 'review', provider.remote, repo);
    write(path.join(repo, 'config/time-policy.json'), JSON.stringify(reviewJoinPolicyArtifact({ allowMerge: true })));
    write(path.join(repo, 'workflow.config.json'), JSON.stringify({ product: { name: 'classifier-lifecycle', targetUser: 'tests' },
      verificationPolicy: { artifact: 'config/time-policy.json' }, adapters: {
      tasks: { provider: 'backlog-md', storage: 'backlog', stateMap: 'config/state-map.json' },
      agents: { models: { custom: 'stub/custom' } },
      missions: { baseDir: 'missions', branchPrefix: 'mission/', worktreePattern: '../<repo>-<slug>' },
      verification: { command: 'node --check answer.mjs', defaultArea: 'all', integrationCoverage: {
        command: 'node --check answer.mjs', checks: { lifecycle: ['required-output'] },
      } },
      review: { provider: 'forgejo', remote: 'review', baseUrl: provider.baseUrl, repo: 'human/probe', tmpDir: path.join(root, 'review-artifacts') },
      gates: { preIntegration: [{ key: 'required-output', command: 'node answer.mjs' }] },
    } }, null, 2));
    write(path.join(repo, 'config/state-map.json'), JSON.stringify({ ready: 'refined', approved: 'ready-for-integration' }));
    const agentConfig = (review: readonly string[]) => JSON.stringify({ steps: {
      draft: { eligible: ['custom'], selection: 'random' }, active: { eligible: ['custom'], selection: 'random' },
      review: { eligible: review, selection: 'random' },
    } }, null, 2);
    // Both live and recorded one-reviewer fixtures declare exactly one
    // independent general reviewer; the two-reviewer fixture adds codex only
    // after the first requested-change repair.
    write(path.join(repo, 'config/agents.json'), agentConfig(['custom', 'claude']));
    write(path.join(repo, `backlog/tasks/${slug} - Classifier-lifecycle.md`), `---\nid: TASK-9001\ntitle: Classifier lifecycle\nstatus: backlog\nassignee: []\nlabels: [ai_sdlc]\ndependencies: []\n---\n\n## Description\n\nPreserve required Hello output.\n`);
    // The live fixture's independent regression appears when the requested status is set.
    // Round one passes the gate. The red gate in round two settles alongside Jev's approval of F1.
    const initialAnswer = recorded
      ? "const output = process.argv[2] === 'review' ? 'Goodbye' : 'Hello';\n"
      : `import { readFileSync } from 'node:fs';
const status = readFileSync(new URL('./deliverable.txt', import.meta.url), 'utf8').trim();
const output = status === 'status=ready' ? 'Goodbye' : 'Hello';
`;
    write(path.join(repo, 'answer.mjs'), `${initialAnswer}if (output !== 'Hello') { throw new Error('required Hello output is missing'); }\nconsole.log(output);\n`);
    git(repo, 'config', 'user.name', 'Isolated Lifecycle'); git(repo, 'config', 'user.email', 'probe@example.test');
    git(repo, 'add', '.'); git(repo, 'commit', '-m', 'initial fixture');
    const remote = new URL(provider.remote);
    remote.username = 'human'; remote.password = fs.readFileSync(path.join(process.env.FORGEJO_HOME, 'tokens/human'), 'utf8');
    // Credential is passed to Git only; no command or remote containing it is logged or persisted.
    git(repo, 'push', remote.href, 'main');
    let executeLaunches = 0;
    let repairLaunches = 0;
    let reviewLaunches = 0;
    const reviewIdentities: string[] = [];
    async function recordRepairEvidence(worktree: string, checkpoint: string, evidence: string, next: string) {
      await px(worktree, ['checkpoint', 'record', '--slug', slug, '--name', checkpoint,
        '--expected-version', String(readDb('SELECT version FROM missions')[0].version),
        '--criterion', 'The lifecycle reaches integration through the real CLI', '--evidence', evidence, '--next', next]);
    }
    setCommandPathProbe(() => '/in-process-fake-agent');
    setLauncherHealthProbe(() => ({ ok: true as const }));
    setWorkflowLaunchPort(options => {
      transcript.push(`agent: ${options.prompt.match(/^Mode:.*$/m)?.[0] ?? options.prompt.slice(0, 120)}`);
      const reviewing = /^Mode: review\./m.test(options.prompt);
      if (reviewing) {
        reviewLaunches++;
        reviewIdentities.push(options.prompt.match(/--actor\s+([a-z][a-z0-9-]*)/i)?.[1] ?? 'unknown');
        assert.ok(reviewLaunches <= (recorded ? generalReviewers : 2),
          'Jev must replace the ordinary repeat reviewer while the changed integration patch still receives repository review');
      }
      const executing = /^Mode: execute after lock\./m.test(options.prompt);
      const repairing = /Joint automated repair evidence.*Integration tests run/m.test(options.prompt);
      if (executing) { executeLaunches++; }
      if (repairing) {
        repairLaunches++;
        assert.equal(reviewLaunches, 1, 'Jev clears the ordinary re-review before integration repair starts');
        assert.notEqual(readDb('SELECT status FROM missions')[0].status, 'integration',
          'the red gate prevents integration of the Jev-cleared revision');
      }
      const actingOnReview = /^Mode: act-on-review\./m.test(options.prompt);
      if (reviewing || actingOnReview) {
        const resultPromise = (async () => {
          if (repairing) {
            assert.match(options.prompt, /required Hello output is missing/);
            const checkpoint = /^\s*(CP-\d+) — required-output\s*$/m.exec(options.prompt)?.[1];
            assert.ok(checkpoint, 'the retained failure prompt identifies the required-output repair checkpoint');
            write(path.join(options.worktree!, 'answer.mjs'), "const output = 'Hello';\nconsole.log(output);\n");
            git(options.worktree!, 'add', 'answer.mjs');
            git(options.worktree!, 'commit', '-m', 'preserve required Hello output');
            const revision = git(options.worktree!, 'rev-parse', 'HEAD');
            await recordRepairEvidence(options.worktree!, checkpoint,
              `answer.mjs:1 restores the required Hello output after the ready status is set (commit ${revision})`,
              'Let the verification policy rerun the required-output gate against the repaired revision.');
            await px(options.worktree!, ['resolve', '--slug', slug, '--actor', 'custom', '--finding', 'TESTS',
              '--fixed', 'answer.mjs restores the required Hello output']);
          } else if (reviewing) {
            const actor = String(readDb('SELECT reviewer FROM mission_review_rounds ORDER BY position DESC LIMIT 1')[0].reviewer);
            if (reviewLaunches === 1) {
              await px(options.worktree!, ['review', '--submit-review', 'request-changes', '--slug', slug, '--actor', actor,
                '--finding', 'F1', '--summary', recorded ? 'answer.mjs must preserve Hello output with the review argument' : 'deliverable.txt must contain exactly status=ready',
                '--location', recorded ? 'answer.mjs:1' : 'deliverable.txt:1', '--comment', recorded ? 'Fix output in answer.mjs' : 'Replace the placeholder in deliverable.txt with the single line status=ready.']);
            } else {
              await px(options.worktree!, ['review', '--submit-review', 'approve', '--slug', slug, '--actor', actor, '--message', 'Remaining general reviewer approves the exact Jev-cleared revision.']);
            }
          } else {
            if (recorded) { write(path.join(options.worktree!, 'answer.mjs'), "console.log('Hello');\n"); }
            else { write(path.join(options.worktree!, 'deliverable.txt'), 'status=ready\n'); }
            if (generalReviewers === 2) {
              write(path.join(options.worktree!, 'config/agents.json'), agentConfig(['custom', 'claude', 'codex']));
            }
            git(options.worktree!, 'add', recorded ? 'answer.mjs' : 'deliverable.txt', 'config/agents.json'); git(options.worktree!, 'commit', '-m', 'repair requested output');
            await recordRepairEvidence(options.worktree!, 'CP-2',
              recorded ? 'answer.mjs restores the requested Hello output' : 'deliverable.txt records the requested ready status',
              'Review the repaired finding.');
            await px(options.worktree!, ['resolve', '--slug', slug, '--actor', 'custom', '--finding', 'F1', '--fixed',
              recorded ? 'answer.mjs now preserves Hello output' : 'deliverable.txt:1 replaces the placeholder with exactly status=ready']);
          }
          return { status: 0, stdout: '', stderr: '' };
        })();
        return { invocation: { command: 'fixture-lifecycle-agent', args: [], options: { cwd: options.worktree! } }, resultPromise };
      }
      return fakeLifecycleAgent(options);
    });
    // Execute the fixture worker in process so it retains the fake launcher,
    // using the same single-mission write fence as mission-lifecycle.test.ts.
    const operationId = `classifier-lifecycle:${slug}`;
    configureMissionWriteAuthorization({ operationId, generation: 1, async assert(id) {
      assert.equal(id, slug, 'the isolated worker may only mutate its fixture mission');
    } });
    await px(repo, ['draft', slug, '--agent', 'custom']);
    retainLifecycleFixtureOperation(resolveCanonicalRepositoryId(repo), home, slug, operationId);
    if (recorded) {
      // Prepare an executed candidate so the operator's public review command owns both review rounds.
      const services = await createMissionApplicationServices(worktree);
      const id = missionId(slug);
      const loaded = await services.store.load(id);
      assert.equal(loaded.kind, 'found');
      const started = await services.lifecycle.transition({
        operationId, missionId: id, expectedVersion: loaded.version, capabilities: new Set(['mission:transition']),
        command: { type: 'activate', agent: agentFamily('custom') }, actor: 'custom', occurredAt: new Date().toISOString(),
      });
      assert.equal(started.status, 'completed', started.error?.message ?? 'the fixture mission could not activate');
      await fakeLifecycleAgent({ prompt: `Mode: execute after lock.\nMission: ${slug}`, worktree }).resultPromise;
      git(worktree, 'add', 'deliverable.txt');
      git(worktree, 'commit', '-m', 'prepare the implemented fixture');
      await px(worktree, ['review', slug, '--reviewer', 'claude']);
    } else {
      await px(worktree, ['active', slug, '--implementer', 'custom', '--reviewer', 'claude']);
    }
    assert.equal(readDb('SELECT status FROM missions')[0].status, 'review',
      'a green automated join leaves the approved revision waiting for human review');
    const gateRun = readIntegrationGateRun(worktree);
    assert.equal(gateRun?.status, 'passed');
    assert.ok(gateRun.revision);
    const decidedRevision = readDb('SELECT decided_revision FROM mission_review_rounds ORDER BY position DESC LIMIT 1')[0].decided_revision;
    assert.equal(gateRun.revision, decidedRevision);
    assert.ok(verificationEquivalentRevision(worktree, gateRun.revision, git(worktree, 'rev-parse', 'HEAD')),
      'the final lane bookkeeping preserves the tested tree');
    assert.deepEqual(gateRun.outcomes.map(({ key, exitCode }) => [key, exitCode]), [['required-output', 0]]);
    const measurements = readDb('SELECT samples FROM review_classifier_measurements').flatMap(row => records(JSON.parse(String(row.samples))));
    assert.ok(measurements.some(row => row.round === 1 && row.reason === 'first-review'
      && row.classificationMs === null && row.provider === null), 'first review records a skip without calling Jev (TASK-2703)');
    const prs = records(await provider.api('GET', '/repos/human/probe/pulls?state=open'));
    assert.equal(prs.length, 1);
    if (recorded) {
      assert.equal(recordedCalls, 3);
      assert.equal(reviewLaunches, generalReviewers, `one initial reviewer plus ${generalReviewers - 1} general repeat-review launches`);
      assert.deepEqual(reviewIdentities, Array(generalReviewers).fill('claude'));
      const classified = readDb('SELECT * FROM mission_review_rounds').filter(row => {
        const policy = row.reviewer_policy ? record(JSON.parse(String(row.reviewer_policy))) : null;
        return row.classifier_source !== null || policy?.classifierApproval !== undefined;
      });
      assert.equal(classified.length, 1, transcript.join('\n'));
      assert.equal(classified[0].decision_kind, 'approved');
      const policy = classified[0].reviewer_policy ? record(JSON.parse(String(classified[0].reviewer_policy))) : null;
      const contribution = policy?.classifierApproval ? record(policy.classifierApproval) : null;
      const source: unknown = classified[0].classifier_source ? JSON.parse(String(classified[0].classifier_source)) : contribution?.source;
      assertClassifierReviewSource(source);
      assert.equal(source.score, 0.53);
      assert.equal(source.model, 'typesafe/jev-1.13-20260917');
      assert.equal(source.candidateRevision, classified[0].decided_revision);
      assert.deepEqual(source.findingIds, ['F1']);
      assert.equal(source.obligations, undefined);
      assert.equal(record(policy).independentAvailable, generalReviewers);
      assert.equal(contribution?.replacedReviewer, generalReviewers === 2 ? 'codex' : 'claude');
      const reviewerResults = classified[0].reviewer_results ? records(JSON.parse(String(classified[0].reviewer_results))) : [];
      assert.deepEqual(reviewerResults.map(result => result.agentFamily), generalReviewers === 2 ? ['claude'] : []);
      const reviews = records(await provider.api('GET', `/repos/human/probe/pulls/${prs[0].number}/reviews`));
      assert.ok(reviews.some(review => record(review.user).login === 'jev' && review.state === 'APPROVED'
        && String(review.body).includes(`revision: ${source.candidateRevision}`)
        && String(review.body).includes(`[classifier-decision:${source.decisionId}]`)),
      'the existing publication boundary names the verified local revision in its approval body');
      assert.ok(measurements.some(row => row.round === 2 && row.route === 'clear' && row.shadow === false));
      assert.deepEqual(readDb('SELECT id FROM missions').map(row => row.id), [slug]);
      assert.equal(readDb('PRAGMA integrity_check')[0].integrity_check, 'ok');
      const stats = await px(repo, ['stats']);
      assert.doesNotMatch(stats, /first-review|first review/);
      assert.equal(stats.split('\n').filter(line => /^\| (This|Last) week.*\| re-review\s+\|/.test(line)).length, 2);
      assert.match(stats, /Jev contribution\s+\|.*General reviewer decision\s+\|.*Jev contribution share/);
      t.diagnostic(`Recorded ${sample.id}: public px review with ${generalReviewers} available general reviewer(s) approved ${source.candidateRevision} for human review; launches=${reviewIdentities.join(',') || 'none-after-Jev'}, Jev publication and isolated SQLite policy agree, V3 score 0.53, three pinned responses, no live model calls. Fixture cleanup removes repository, operator store and Forgejo container.`);
      return;
    }
    transcript.push('Classifier measurements: ' + JSON.stringify(readDb('SELECT samples FROM review_classifier_measurements')));
    const rounds = readDb('SELECT * FROM mission_review_rounds ORDER BY position');
    const revoked = rounds.find(row => row.revoked_cause === 'stale-approval');
    assert.ok(revoked, 'the retained test repair withdraws approval of the previous candidate');
    assert.notEqual(revoked.decided_revision, decidedRevision, 'the repaired patch needs its own approval');
    assert.equal(rounds.at(-1)?.decision_kind, 'approved');
    assert.equal(executeLaunches, 1);
    assert.equal(repairLaunches, 1, 'policy starts one implementer for the retained failure');
    assert.deepEqual(reviewIdentities, rounds.at(-1)?.classifier_source ? ['claude'] : ['claude', 'claude']);
    assert.equal(revoked.decision_kind, 'approved');
    const livePolicy = record(JSON.parse(String(revoked.reviewer_policy)));
    assert.deepEqual([livePolicy.mode, livePolicy.requiredApprovals, livePolicy.selected, livePolicy.independentAvailable],
      ['one-independent', 1, ['claude'], 1], 'the live ordinary re-review records the one-general-reviewer policy Jev satisfies');
    const source: unknown = JSON.parse(String(revoked.classifier_source));
    assertClassifierReviewSource(source);
    assert.equal(source.identity, 'jev');
    assert.equal(source.integrationRepair, undefined);
    assert.equal(source.candidateRevision, revoked.decided_revision);
    assert.ok(measurements.some(row => row.model && row.classificationMs !== null && row.route === 'clear'), 'live Jev call must clear the packet');
    const reviews = records(await provider.api('GET', `/repos/human/probe/pulls/${prs[0].number}/reviews`));
    assert.ok(reviews.some(review => record(review.user).login === 'jev' && review.state === 'APPROVED'
      && review.dismissed === true && String(review.body).includes(`revision: ${source.candidateRevision}`)),
    'Forgejo keeps the original exact-revision Jev publication as a dismissed approval');
    // A lane transition can commit locally after the last push, so the PR head
    // trails the revision Jev judged (TASK-2675).
    const pushedHead = git(worktree, 'rev-parse', 'HEAD');
    git(worktree, 'commit', '--allow-empty', '-m', 'backlog: local lane transition');
    const localRevision = git(worktree, 'rev-parse', 'HEAD');
    assert.notEqual(localRevision, pushedHead);
    const { createReviewClassification } = await import('../../../src/composition/review-classification.js');
    assert.equal(await createReviewClassification(slug, worktree, resolveConfiguration(process.env).decision)
      .publish({ ...source, candidateRevision: localRevision }, 'clear', 'Classifier cleared the prior findings. [TASK-2675]'), true,
    'Jev publication must not depend on the PR head matching a later local revision');
    git(worktree, 'reset', '--hard', pushedHead);
    assert.equal(readDb('SELECT status FROM missions')[0].status, 'review',
      'publishing classifier evidence leaves human approval pending');
    const currentPr = record(await provider.api('GET', `/repos/human/probe/pulls/${prs[0].number}`));
    await provider.api('POST', `/repos/human/probe/pulls/${prs[0].number}/reviews`, {
      event: 'APPROVED', body: 'Integrate repaired fixture', commit_id: record(currentPr.head).sha,
    });
    await px(worktree, ['integrate', slug]);
    assert.equal(readDb('SELECT status FROM missions')[0].status, 'done');
    assert.deepEqual(readDb('SELECT id FROM missions').map(row => row.id), [slug]);
    assert.equal(readDb('PRAGMA integrity_check')[0].integrity_check, 'ok');
    assert.equal(fs.existsSync(worktree), false);
    assert.match(git(repo, 'show', 'main:answer.mjs'), /const output = 'Hello'/);
    assert.equal(git(repo, 'show', 'main:deliverable.txt'), 'status=ready');
    t.diagnostic(`Live Jev ${source.provider}/${source.model}: approved ${source.candidateRevision}; real Forgejo publication, isolated SQLite approval and integration closeout verified.`);
  } catch (error) {
    if (fs.existsSync(worktree)) {
      const first = readDb('SELECT revision FROM mission_review_rounds ORDER BY position LIMIT 1')[0];
      if (first) { t.diagnostic(git(worktree, 'diff', String(first.revision), 'HEAD')); }
    }
    t.diagnostic(transcript.join('\n').split('\n').filter(Boolean).slice(-100).join('\n')); throw error;
  }
}
