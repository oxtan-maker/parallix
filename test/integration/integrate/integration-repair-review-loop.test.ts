// TASK-2620 red-to-green reproduction for the supervised integration-repair
// loop. Reproduces the task-2591 failure and re-review on the pending
// successor round, where the concurrent integration gate goes red.
//
// Durable assertions detect a run that skips the repair after the budget or
// chains `px integrate` after `review` and merges the re-approved
// work in the same invocation (the mission moves to `done`).
// The run repairs once through the bounded implementer budget,
// re-reviews the repaired revision through `px review <slug>`, and then
// stops in review for the human verdict. The policy has no merge action in
// this fixture.
//
// The fixture replaces the agent launcher and disables the review provider.
// A real shell gate checks the worktree. Assertions read durable review,
// gate and lane evidence.
// This contract measures the repair workflow, not cold TypeScript module loading.
// Load the CLI registries with the other immutable imports; all command execution,
// fixture creation and teardown stay inside the budgeted case.
import '../../../src/composition/cli-command-registry.js';
import '../../../src/composition/cli-brief-writes.js';
import '../../../src/composition/cli-review-verbs.js';
import '../../../src/application/rebase-workflow.js';
import '../../../src/adapters/rebase/rebase-workflow-adapter.js';
import '../../../src/composition/production-capabilities.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { format } from 'node:util';

import { setCommandPathProbe, setLauncherHealthProbe, setWorkflowLaunchPort } from '../../../src/adapters/agents/agents.js';
import { run } from '../../../src/composition/create-cli.js';
import { fixturePolicyBinding, integrationRepairCheckpoint, openRepairFixture, seedGit } from '../../lib/integration-repair-fixture.js';
import { recordApproval, recordImplementerResolution, recordRequestedChanges } from '../../../src/adapters/review/review-round.js';
import { reviewerResultAttribution } from '../../../src/adapters/review/reviewer-result-attribution.js';
import { missionId } from '../../../src/domain/mission.js';
import { reviewFindingId, revokeApprovedDecision, reviewStatus } from '../../../src/domain/review.js';
import { SqliteMissionStore } from '../../../src/adapters/sqlite/mission-store.js';
import { createMissionAuthority } from '../../../src/composition/mission-authority.js';
import { missionVersion } from '../../../src/application/domain-ports.js';
import { setLogger } from '../../../src/application/presentation/cli-format.js';
import { REVIEW_START_DECISION_EVENT } from '../../../src/application/verification-policy/review-start-decision.js';
import { createIntegrationVerificationEvidencePort, readIntegrationGateResult, readIntegrationGateRun } from '../../../src/adapters/verification/integration-verification-proof.js';
import { resolveConfiguration } from '../../../src/composition/config.js';
import { reviewJoinPolicyArtifact, syntheticPolicyArtifactV2 } from '../../unit/application/verification-policy/policy-artifact.fixture.js';
import { fakeLifecycleAgent } from '../../fixtures/e2e-lifecycle-fake-agent.js';
import { captureRecoveryEvidence } from '../../../src/application/recovery-evidence.js';
import { MissionCheckpointService } from '../../../src/application/mission-checkpoint-service.js';
import { OperationalHistoryService } from '../../../src/application/services/operational-history-service.js';
import { SqliteOperationalHistoryRepository } from '../../../src/adapters/sqlite/operational-history-repository.js';

async function integrate(slug: string, worktree: string, args: string[] = []): Promise<number> {
  return await run(['integrate', slug, ...args], {
    baseCwd: worktree,
    log: () => '',
    error: () => '',
  });
}

test('TASK-2620, PX-0079: a red integration gate repairs once and re-reviews before human approval', async (t) => {
  const fixture = await openRepairFixture({ slug: 'px-2620', recordBaseline: true,
    configuredVerification: false, verificationPolicy: fixturePolicyBinding() });
  t.after(() => fixture.close());
  t.after(() => { setWorkflowLaunchPort(null); setCommandPathProbe(null); setLauncherHealthProbe(null); });
  // This contract asserts durable state and selected status output below; rendering
  // the workflow's otherwise-unobserved progress only consumes its finite CPU budget.
  const output: string[] = [];
  const originalLogger = setLogger({ log: line => { output.push(String(line)); }, error: line => { output.push(String(line)); } });
  t.after(() => setLogger(originalLogger));
  // The fake agent runs inside this process, so its writes share the CLI's
  // connection while the policy's integration tests and reviewer run together.
  const { store, lifecycle } = await createMissionAuthority(fixture.worktree);
  const reviewPorts = { missionStore: store, lifecycleService: lifecycle };
  const finding = { id: reviewFindingId('A1'), summary: 'Repair the failed integration gate', location: null };
  const original = await store.load(missionId(fixture.slug));
  assert.equal(original.kind, 'found');
  const originalMission = original.mission;
  assert.equal(originalMission.closedAt, null);
  const approvedRounds = originalMission.review!.rounds.length;
  // Start at the operator-opened successor. The review-start contract and
  // lifecycle suite cover the approval stand-down through its public entry.
  const pending = revokeApprovedDecision(originalMission.review!, approvedRounds, {
    revokedBy: 'operator', revokedAt: '2026-09-20T12:00:00.000Z',
    reason: 'Operator requested a fresh review round with px review.', cause: { kind: 'operator' },
  });
  await store.save({ ...originalMission, status: 'review', rawStatus: 'review', review: pending }, original.version);

  setCommandPathProbe(() => '/fixture-agent');
  setLauncherHealthProbe(() => ({ ok: true as const }));
  const prompts: { review: string[]; repair: string[] } = { review: [], repair: [] };
  setWorkflowLaunchPort(({ prompt, worktree }: { prompt: string; worktree?: string }) => ({
    invocation: { command: 'fixture-agent', args: [], options: { cwd: worktree } },
    resultPromise: (async () => {
      const isReview = /^Mode: review\./m.test(prompt);
      prompts[isReview ? 'review' : 'repair'].push(prompt);
      if (isReview) {
        // The public review entry launches the fixture agent. Publish its verdict
        // through the same decision owner without bootstrapping another CLI entry.
        const mission = await fixture.load();
        const round = mission.review!.rounds.at(-1)!;
        const verdict = { comment: 'Repair verified', decidedAt: new Date().toISOString(),
          revision: round.reviewerPolicy?.revision ?? round.subject.revision,
          result: reviewerResultAttribution(round.reviewer, { status: 0 }) };
        const result = prompts.review.length === 1
          ? await recordRequestedChanges(fixture.slug, { ...verdict, findings: [finding] }, reviewPorts)
          : await recordApproval(fixture.slug, { ...verdict, promotion: 'verdict' }, reviewPorts);
        assert.deepEqual(result, { outcome: 'recorded' });
      } else {
        // The bounded implementer budget: one repair, committed so the gate
        // re-run verifies a finalized tree.
        fs.writeFileSync(path.join(fixture.worktree, 'repaired.txt'), 'ok\n');
        const resultingRevision = seedGit(fixture.worktree, [
          ['add', 'repaired.txt'], ['commit', '-qm', 'repair'], ['rev-parse', 'HEAD'],
        ]);
        const current = await store.load(originalMission.id);
        assert.equal(current.kind, 'found');
        const proof = await new MissionCheckpointService(store).record({
          operationId: 'review-repair-proof', missionId: originalMission.id, capabilities: new Set(['checkpoint:record']),
          expectedVersion: current.version, checkpoint: { missionId: originalMission.id,
            name: 'CP-1', goalCheck: [{ criterion: 'feature ships', evidence: 'repaired.txt; test -f repaired.txt' }],
            nextActionText: 'Submit the repaired revision for review' },
        });
        assert.equal(proof.status, 'completed', proof.error?.message ?? 'record fix evidence before review preparation');
        const resolved = await recordImplementerResolution(fixture.slug, {
          itemDispositions: [{ kind: 'fixed', findingId: finding.id }],
          evidence: 'repaired.txt; focused verification passed', resultingRevision,
          respondedAt: new Date().toISOString(), expectedVersion: proof.value!.version,
        }, reviewPorts);
        assert.deepEqual(resolved, { outcome: 'recorded' });
      }
      return { status: 0, stdout: '', stderr: '', telemetry: { provider: 'fixture', cost_usd: 0.02 } };
    })(),
  }));

  const code = await run(['review', fixture.slug], { baseCwd: fixture.worktree, log: () => '', error: line => { output.push(line); return ''; } });
  assert.equal(fixture.git(fixture.worktree, ['status', '--porcelain']), '',
    'retained runtime output leaves the finalized mission tree clean');
  assert.ok(fs.existsSync(path.join(fixture.worktree, 'repaired.txt')), output.join('\n'));
  assert.equal(fixture.git(fixture.worktree, ['show', 'HEAD:repaired.txt']), 'ok',
    'the successful repair remains a committed verification input');
  const mission = await fixture.load();
  const events = await fixture.laneEvents();

  // The gate ran red and the bounded implementer budget attempted one repair.
  assert.equal(mission.review!.rounds.length, approvedRounds + 2,
    `the repaired revision opens one re-review after the pending round\n${output.join('\n')}`);
  assert.deepEqual(mission.review!.rounds[0].decision, pending.rounds[0].decision,
    'the repair preserves the prior approval and its revocation');
  assert.equal(prompts.repair.length, 1, 'the bounded repair budget attempted one repair');
  assert.equal(prompts.review.length, 2, 'the repaired revision received one independent re-review');
  assert.equal(readIntegrationGateResult(fixture.worktree)?.status, 'passed', 'the real gate passed after the committed repair');
  const history = await new SqliteMissionStore(fixture.database).checkpointHistory(mission.id);
  assert.deepEqual(history.find(version => version.checkpoint.name === 'CP-1')?.checkpoint.goalCheck,
    originalMission.checkpoints.find(cp => cp.name === 'CP-1')?.goalCheck,
    'the new evidence leaves the earlier implementation checkpoint in history (TASK-2695)');
  assert.equal(mission.checkpoints.some(cp => cp.repair), false,
    'an operator-requested fresh round uses the normal policy repair instead of retaining an integration incident');
  assert.equal(reviewStatus(mission.review!), 'approved', 'the repaired revision was re-reviewed and approved');
  assert.equal(code, 0, 'the run stops cleanly without failing');
  assert.equal(mission.status, 'review', 'the re-approved mission waits for human review');
  assert.equal(events.at(-1)?.to_status, 'review', 'agent approval cannot advance the lane');

  // AC3: the repair agent is told the story: approved revision, failed gate, command, logs.
  const repair = prompts.repair.join('\n');
  assert.match(repair, new RegExp(fixture.approvedRevision), 'the repair prompt names the approved revision');
  assert.match(repair, /Integration tests failed on/, 'the repair prompt carries the failed policy tests join');
  assert.match(repair, /repaired\.txt is missing/, 'the repair prompt carries the captured gate output');
  // AC6: the re-review uses the normal reviewer contract and names the repaired interdiff.
  const repairedRevision = String(mission.review!.rounds.at(-1)!.subject.revision);
  const review = prompts.review.join('\n');
  assert.notEqual(repairedRevision, fixture.approvedRevision, 'the re-reviewed round names the repaired commit');
  assert.match(review, /fullReviewArtifact/, 'the re-review points to the complete prior audit trail');
  const repairedBaseline = mission.review!.rounds.at(-1)!.subject.baseline;
  assert.ok(review.includes(`git diff ${repairedBaseline}..HEAD`), 'the re-review prompt names the repaired diff baseline');
});

test('persisted integration repair with retained gate debt resumes through review before landing (TASK-2859.12)', async (t) => {
  // The gate records each run outside the worktree, so the count proves who started it without dirtying the checkout.
  const gateRuns = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'px-gate-runs-')), 'runs.log');
  t.after(() => fs.rmSync(path.dirname(gateRuns), { recursive: true, force: true }));
  const fixture = await openRepairFixture({ slug: 'task-2819', gateCommand: `echo run >> '${gateRuns}'`, verificationPolicy: fixturePolicyBinding() });
  t.after(() => fixture.close());
  t.after(() => { setWorkflowLaunchPort(null); setCommandPathProbe(null); setLauncherHealthProbe(null); });
  const original = await fixture.load();
  const baseHead = fixture.git(fixture.repo, ['rev-parse', 'main']);
  fs.writeFileSync(path.join(fixture.worktree, 'repaired.txt'), 'restart repair\n');
  seedGit(fixture.worktree, [['add', 'repaired.txt'], ['commit', '-m', 'repair before restart']]);
  const repairedRevision = fixture.git(fixture.worktree, ['rev-parse', 'HEAD']);
  const retainedFailure = captureRecoveryEvidence({ missionId: fixture.slug, command: ':', cwd: fixture.worktree,
    capturedRevision: fixture.approvedRevision, exitCode: 1, signal: null, stdout: '', stderr: 'historical retained gate failure' });
  assert.ok(retainedFailure.ok && retainedFailure.ref, `retained failure evidence: ${retainedFailure.error}`);
  // Persist the state an interrupted gate repair leaves. The public integrate
  // command must reload it and enter tryResumeIntegration, before gate setup.
  await new SqliteMissionStore(fixture.database).save({ ...original,
    status: 'active', rawStatus: 'active', closedAt: null,
    checkpoints: [...original.checkpoints, { missionId: original.id, name: 'CP-2', nextActionText: 'repair then re-review',
      goalCheck: [{ criterion: 'feature ships', evidence: 'historical evidence' }], repair: { incidentId: 'old-gate', command: ':',
        authorizedGates: [':'], authorizedCriteria: ['feature ships'], attempt: 1, verified: false, evidenceRecorded: true,
        occurrence: { openedMissionRevision: 1, worktree: fixture.worktree, failureRevision: fixture.approvedRevision,
          failureEvidenceId: `${retainedFailure.ref.incidentId}:${retainedFailure.ref.attempt}` } } }],
    review: revokeApprovedDecision(original.review!, 1, {
      revokedAt: '2026-10-25T10:00:00Z', revokedBy: 'workflow', reason: 'Gate failed before interruption',
      cause: { kind: 'integration-gate-failure', gate: 'unit', command: 'npm test', log: 'Restart regression' },
    }),
  }, missionVersion(await fixture.version()));

  assert.equal(await run(['checkpoint', 'record', '--slug', fixture.slug, '--name', 'CP-1',
    '--expected-version', String(await fixture.version()), '--criterion', 'feature ships',
    '--evidence', 'repaired.txt: committed restart repair; test -f repaired.txt',
    '--next', 'Resume independent review after interruption'],
  { baseCwd: fixture.worktree, log: () => '', error: () => '' }), 0);

  const output: string[] = [];
  const previousLogger = setLogger({ log: line => { output.push(String(line)); }, error: line => { output.push(String(line)); } });
  t.after(() => setLogger(previousLogger));
  setCommandPathProbe(() => '/fixture-agent');
  setLauncherHealthProbe(() => ({ ok: true as const }));
  let reviews = 0;
  let repairs = 0;
  setWorkflowLaunchPort(({ prompt, worktree }) => ({
    invocation: { command: 'fixture-agent', args: [], options: { cwd: worktree } },
    resultPromise: (async () => {
      if (!/^Mode: review\./m.test(prompt)) {
        repairs++;
        const checkpointName = integrationRepairCheckpoint(prompt);
        assert.equal(checkpointName, 'CP-2', 'the retained repair names its durable checkpoint');
        const current = await fixture.load();
        const recorded = await new MissionCheckpointService(new SqliteMissionStore(fixture.database)).record({
          operationId: 'retained-repair-proof', missionId: current.id, capabilities: new Set(['checkpoint:record']),
          expectedVersion: missionVersion(await fixture.version()), checkpoint: { missionId: current.id,
            name: checkpointName, goalCheck: [{ criterion: 'feature ships', evidence: 'repaired.txt: retained exact check rerun' }],
            nextActionText: 'Resume independent review after retained repair' },
        });
        assert.equal(recorded.status, 'completed', JSON.stringify(recorded));
        return { status: 0, stdout: '', stderr: '', telemetry: { provider: 'fixture', cost_usd: 0.02 } };
      }
      reviews++;
      assert.match(prompt, /Restart regression/, 'the persisted gate evidence reaches the reviewer');
      assert.ok(prompt.includes(`${fixture.approvedRevision}..${repairedRevision}`));
      assert.match(output.join('\n'), /Sending task-2819 back through review/, 'progress appears before the nested review');
      const current = await fixture.load();
      const round = current.review!.rounds.at(-1)!;
      assert.equal(await run(['verdict', 'approve', '--slug', fixture.slug, '--actor', round.reviewer,
        '--expected-version', String(await fixture.version()), '--comment', 'Restart repair verified'],
      { baseCwd: fixture.worktree, log: () => '', error: () => '' }), 0);
      return { status: 0, stdout: '', stderr: '', telemetry: { provider: 'fixture', cost_usd: 0.02 } };
    })(),
  }));
  const code = await integrate(fixture.slug, fixture.worktree);
  assert.equal(code, 0, output.join('\n'));
  const restarted = await fixture.load();
  assert.equal(repairs, 1, 'the review entry runs the actionable retained repair first');
  assert.equal(reviews, 1);
  assert.equal(restarted.checkpoints.find(checkpoint => checkpoint.name === 'CP-2')?.repair?.verified, true);
  assert.equal(restarted.status, 'review');
  assert.equal(reviewStatus(restarted.review!), 'approved');
  const decidedRevision = String(restarted.review!.rounds.at(-1)!.decision?.revision);
  fixture.git(fixture.worktree, ['merge-base', '--is-ancestor', repairedRevision, decidedRevision]);
  // The nested review's policy owns the one tests action; integrate itself starts no gate and lands nothing.
  assert.equal(fs.readFileSync(gateRuns, 'utf8').trim().split('\n').length, 1, 'only the policy-selected review tests ran the integration gate');
  assert.equal(fixture.git(fixture.repo, ['rev-parse', 'main']), baseHead, 'restart never lands the repair');
  assert.equal(fixture.git(fixture.worktree, ['status', '--porcelain']), '');
  assert.match(output.join('\n'), /re-reviewed and approved; stopping before integration/);
  assert.match(output.join('\n'), /run px integrate task-2819 to record human approval and request integration/);
});

test('public integrate dry-run reports readiness from recorded facts and records no gate run (TASK-2859.10, TASK-2872.02)', async (t) => {
  const artifact = syntheticPolicyArtifactV2();
  artifact.vectors = artifact.vectors.filter((vector: { action: string }) => vector.action === 'human');
  const fixture = await openRepairFixture({ slug: 'task-2859.10', gateCommand: 'true',
    verificationPolicy: { artifact: 'synthetic-policy.json',
      content: JSON.stringify(artifact) } });
  t.after(() => fixture.close());
  const output: string[] = [];
  const previousLogger = setLogger({ log: line => { output.push(String(line)); }, error: line => { output.push(String(line)); } });
  t.after(() => setLogger(previousLogger));
  const baseBefore = fixture.git(fixture.repo, ['rev-parse', 'main']);

  const code = await integrate(fixture.slug, fixture.worktree, ['--dry-run']);
  const rows = await fixture.database.query<{ event_data: string }>(
    'SELECT event_data FROM operational_history WHERE event_type = ? ORDER BY id', [REVIEW_START_DECISION_EVENT]);
  const gateRun = readIntegrationGateRun(fixture.worktree, resolveConfiguration(process.env));
  const mission = await fixture.load();

  // Under the recorded-facts contract a dry run only reads: it selects no tests action, starts no
  // gate, records no approval and lands nothing, even where a policy artifact is configured.
  assert.equal(code, 1, output.join('\n'));
  assert.match(output.join('\n'), /POMDP has not authorized integration.*next action is human/, 'dry-run reports the decision from recorded facts');
  assert.equal(gateRun, null, 'dry-run records no integration gate run');
  assert.equal(rows.length, 0, 'dry-run records no tests action');
  assert.equal(mission.status, 'integration');
  assert.equal(fixture.git(fixture.repo, ['rev-parse', 'main']), baseBefore, 'dry-run does not land');
});

test('fresh approval retains green tests and ready integrate dry-run preserves the checkout (PX-0079)', async t => {
  const slug = 'px-9902';
  const artifact = reviewJoinPolicyArtifact();
  artifact.vectors.push({ action: 'merge', values: artifact.states.map(() => 9) });
  const gate = { key: 'unit', command: ':', order: 1 };
  const fixture = await openRepairFixture({ slug, gateCommand: gate.command, recordBaseline: true,
    postIntegrateCommand: 'printf ran > .git/post-integrate-ran',
    verificationPolicy: { artifact: 'merge-policy.json', content: JSON.stringify(artifact) } });
  t.after(() => fixture.close());
  setCommandPathProbe(() => '/fixture-agent');
  setLauncherHealthProbe(() => ({ ok: true as const }));
  setWorkflowLaunchPort(fakeLifecycleAgent);
  t.after(() => { setWorkflowLaunchPort(null); setCommandPathProbe(null); setLauncherHealthProbe(null); });
  fixture.git(fixture.repo, ['checkout', '-qb', 'feature/dry-run-base']);
  fixture.git(fixture.repo, ['config', `branch.mission/${slug}.parallixBase`, 'feature/dry-run-base']);
  const refs = ['rev-parse', 'main', 'feature/dry-run-base'];
  const before = fixture.git(fixture.repo, refs);
  const history = new OperationalHistoryService(new SqliteOperationalHistoryRepository(fixture.database));
  const mission = await fixture.load();
  const configuration = resolveConfiguration(process.env);
  const receipt = await createIntegrationVerificationEvidencePort(configuration).start(fixture.worktree, [gate], { missionId: mission.id, operatorInvocation: false });
  assert.ok(receipt);
  receipt.complete([{ ...gate, exitCode: 0 }], 'passed');
  const recorded = readIntegrationGateResult(fixture.worktree);
  assert.equal(recorded?.status, 'passed');
  await history.recordIntegrationValidation({ missionId: mission.id, sha: fixture.approvedRevision, hooks: [gate.key] });

  const output: string[] = [];
  const log = (...args: unknown[]) => { output.push(format(...args)); return ''; };
  const previousLogger = setLogger({ log, error: log });
  t.after(() => setLogger(previousLogger));
  const runCommand = (args: string[]) => run(args, { baseCwd: fixture.worktree, log, error: log });
  assert.equal(await runCommand(['review', slug]), 0, output.join('\n'));
  assert.match(output.join('\n'), /stood down the approval.*continuing in the fresh review round/);
  assert.match(output.join('\n'), /Reviewer approval recorded/);
  const rereviewed = await fixture.load();
  assert.equal(reviewStatus(rereviewed.review!), 'approved');
  assert.deepEqual(readIntegrationGateResult(fixture.worktree), recorded);

  assert.equal(await runCommand(['review', slug, '--submit-review', 'approve']), 0, output.join('\n'));
  assert.equal(await runCommand(['integrate', slug, '--dry-run']), 0, output.join('\n'));
  assert.ok(fs.existsSync(fixture.worktree));
  assert.equal(fixture.git(fixture.repo, refs), before);
  assert.equal(fs.existsSync(path.join(fixture.repo, '.git', 'post-integrate-ran')), false);
});

