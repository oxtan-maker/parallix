// The stale-approval case exercises admission to a fresh concurrent round.
// The repair case independently starts at that round's entry state and runs
// a red integration gate through repair and re-review (TASK-2620).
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
import { verifiedPolicyTestsReceipt } from '../../../src/domain/repair-coverage.js';
import { applyImplementerCommand, applyReviewerCommand, changeRevision, currentReviewRound, reviewFindingId, revokeApprovedDecision, reviewStatus } from '../../../src/domain/review.js';
import { SqliteMissionStore } from '../../../src/adapters/sqlite/mission-store.js';
import { createMissionAuthority } from '../../../src/composition/mission-authority.js';
import { missionVersion } from '../../../src/application/domain-ports.js';
import { setLogger } from '../../../src/application/presentation/cli-format.js';
import { REVIEW_START_DECISION_EVENT } from '../../../src/application/verification-policy/review-start-decision.js';
import { createIntegrationVerificationEvidencePort, readIntegrationGateResult, readIntegrationGateRun } from '../../../src/adapters/verification/integration-verification-proof.js';
import { VerificationReadSnapshot } from '../../../src/adapters/verification/verification-read-snapshot.js';
import { loadPhaseGates, runPhaseGates } from '../../../src/adapters/config/repository-gates.js';
import { resolveConfiguration } from '../../../src/composition/config.js';
import { reviewJoinPolicyArtifact, syntheticPolicyArtifactV2 } from '../../unit/application/verification-policy/policy-artifact.fixture.js';
import { fakeLifecycleAgent } from '../../fixtures/e2e-lifecycle-fake-agent.js';
import { captureRecoveryEvidence } from '../../../src/application/recovery-evidence.js';
import { MissionCheckpointService } from '../../../src/application/mission-checkpoint-service.js';
import { OperationalHistoryService } from '../../../src/application/services/operational-history-service.js';
import { SqliteOperationalHistoryRepository } from '../../../src/adapters/sqlite/operational-history-repository.js';
import { runPolicyTestsAction } from '../../../src/adapters/cli/commands/integrate.js';
import { checkpointEvidenceReferences, createMissionApplicationServices } from '../../../src/composition/mission-services.js';
import { createCheckpointCommand } from '../../../src/interfaces/cli/mission-writes.js';
import { createResolveCommand } from '../../../src/interfaces/cli/review-verbs.js';
import { reviewVerbPorts } from '../../../src/composition/cli-review-verbs.js';
import { createVerificationPolicyReaders } from '../../../src/composition/verification-policy-readers.js';
import { SqliteBoardLaneEventRepository } from '../../../src/adapters/sqlite/board-lane-event-repository.js';
import { HUMAN_REVIEW_PASS_EVENT } from '../../../src/application/ports/verification-policy.js';
import { recordHumanReviewPass } from '../../../src/application/verification-policy/human-review-pass.js';
import { recordApprovalSuperseded } from '../../../src/domain/approval-coverage.js';
import { missionApprovalCoverage, recordBranchMove } from '../../../src/application/approval-coverage.js';
import { createGitChangeIdentity } from '../../../src/adapters/git/change-identity.js';
import { ensureRebaseCompletionRecorder } from '../../../src/adapters/git/rebase-completion-recorder.js';
import { writeJson } from '../../../src/adapters/storage/storage.js';
import { recordTestsRepair } from '../../helpers/completed-repair-review.js';
import { reuseFixtureGitReads } from '../../fixtures/git-repository.js';

async function integrate(slug: string, worktree: string, args: string[] = []): Promise<number> {
  return await run(['integrate', slug, ...args], {
    baseCwd: worktree,
    log: () => '',
    error: () => '',
  });
}

function changeReviewedFeature(worktree: string) {
  fs.writeFileSync(path.join(worktree, 'feature.txt'), 'changed after approval\n');
  return changeRevision(seedGit(worktree, [
    ['commit', '-qam', 'change the reviewed patch'], ['rev-parse', 'HEAD'],
  ]));
}

/** Run the real gates for the original receipt consumed by the landing and rebase cases. */
async function recordOriginalTests(fixture: Awaited<ReturnType<typeof openRepairFixture>>, configuration: ReturnType<typeof resolveConfiguration>) {
  const { worktree, slug, approvedRevision } = fixture;
  const result = await runPhaseGates('integration', {
    slug, checkoutPath: worktree, gates: loadPhaseGates(worktree, 'preIntegration'), configuration,
    verificationEvidence: createIntegrationVerificationEvidencePort(configuration), log: () => '', error: () => '',
  });
  assert.ok(result.ok, JSON.stringify(result));
  const receipt = readIntegrationGateRun(worktree, configuration);
  assert.ok(receipt?.gateRunId && receipt.current);
  assert.equal(receipt.revision, approvedRevision);
  return receipt;
}

test('a stale approval opens a fresh concurrent review round (TASK-2620, PX-0081)', async t => {
  const fixture = await openRepairFixture({ slug: 'px-2620', recordBaseline: true, gateCommand: 'test -f feature.txt',
    configuredVerification: false, verificationPolicy: fixturePolicyBinding() });
  t.after(() => fixture.close());
  reuseFixtureGitReads(t, fixture.worktree, fixture.repo);
  t.after(() => { setWorkflowLaunchPort(null); setCommandPathProbe(null); setLauncherHealthProbe(null); });
  const output: string[] = [];
  const capture = (line: unknown) => { const text = String(line); output.push(text); return text; };
  const previousLogger = setLogger({ log: capture, error: capture });
  t.after(() => setLogger(previousLogger));
  const { store, lifecycle } = await createMissionAuthority(fixture.worktree);
  const original = await fixture.load();
  assert.equal(original.closedAt, null);
  const originalRound = currentReviewRound(original.review!);
  const changedCandidate = changeReviewedFeature(fixture.worktree);
  setCommandPathProbe(() => '/fixture-agent');
  setLauncherHealthProbe(() => ({ ok: true as const }));
  const reviewed: string[] = [];
  setWorkflowLaunchPort(({ prompt, worktree }) => ({
    invocation: { command: 'fixture-agent', args: [], options: { cwd: worktree } },
    resultPromise: (async () => {
      assert.match(prompt, /^Mode: review\./m);
      const current = await fixture.load();
      const round = currentReviewRound(current.review!);
      assert.equal(round.number, originalRound.number + 1);
      assert.equal(round.subject.revision, changedCandidate);
      const revision = round.reviewerPolicy?.revision ?? round.subject.revision;
      reviewed.push(revision);
      assert.deepEqual(await recordApproval(fixture.slug, {
        revision, comment: 'Changed candidate verified', decidedAt: new Date().toISOString(), promotion: 'verdict',
        result: reviewerResultAttribution(round.reviewer, { status: 0 }),
      }, { missionStore: store, lifecycleService: lifecycle }), { outcome: 'recorded' });
      return { status: 0, stdout: '', stderr: '' };
    })(),
  }));
  const code = await run(['review', fixture.slug], { baseCwd: fixture.worktree, log: capture, error: capture });
  assert.equal(code, 0, output.join('\n'));
  const mission = await fixture.load();
  assert.equal(mission.review!.rounds.length, original.review!.rounds.length + 1);
  const priorRound = mission.review!.rounds[0];
  assert.deepEqual(priorRound.subject, originalRound.subject, 'the prior round still names the original candidate');
  assert.ok(priorRound.decision?.kind === 'approved');
  const { revocation, supersession, ...judgment } = priorRound.decision;
  assert.equal(revocation?.cause?.kind, 'stale-approval');
  assert.equal(judgment.revision, fixture.approvedRevision);
  assert.deepEqual(judgment, originalRound.decision, 'the stand-down preserves the prior judgment and its provenance');
  assert.deepEqual(supersession, {
    supersedingRevision: changedCandidate,
    supersededAt: revocation?.revokedAt,
    recordedBy: 'px review',
  }, 'direct review records which candidate superseded the approval at stand-down');
  assert.deepEqual(reviewed, [changedCandidate]);
  const joined = `Started agent review, integration tests, and the human review request together for ${changedCandidate}`;
  assert.ok(output.some(line => line.includes(joined)), 'the successor started the concurrent review plan');
  const gate = readIntegrationGateResult(fixture.worktree);
  assert.equal(gate?.status, 'passed');
  assert.equal(gate.revision, changedCandidate, 'the concurrent gate verified the successor candidate');
  assert.equal(mission.status, 'review', 'agent approval cannot advance the lane');
});

test('a settled successor submits once through the public review entry on disposable Git and SQLite (TASK-2882.02)', async t => {
  const fixture = await openRepairFixture({ slug: 'px-2882-02', state: 'undecided-review', recordBaseline: true,
    verificationPolicy: fixturePolicyBinding() });
  t.after(() => fixture.close());
  reuseFixtureGitReads(t, fixture.worktree, fixture.repo);
  t.after(() => { setWorkflowLaunchPort(null); setCommandPathProbe(null); setLauncherHealthProbe(null); });
  const output: string[] = [];
  const capture = (line: unknown) => { const text = String(line); output.push(text); return text; };
  const previousLogger = setLogger({ log: capture, error: capture });
  t.after(() => setLogger(previousLogger));
  const { store, lifecycle } = await createMissionAuthority(fixture.worktree);

  // Settle the seeded round through the real domain and lifecycle transitions:
  // a requested-changes decision, then the implementer resolution on a committed repair.
  const original = await fixture.load();
  const findings = [reviewFindingId('F1')];
  const requested = applyReviewerCommand(original.review!, {
    type: 'request-changes', decidedAt: '2026-12-04T10:00:00.000Z', comment: null,
    revision: currentReviewRound(original.review!).subject.revision,
    findings: [{ id: findings[0], summary: 'Fixture finding', location: null }],
  });
  const decision = await lifecycle.transition({
    operationId: 'fixture-settle-decision', missionId: original.id, capabilities: new Set(['mission:transition']),
    actor: 'custom', occurredAt: '2026-12-04T10:00:01.000Z', command: { type: 'request-changes', review: requested },
  });
  assert.equal(decision.status, 'completed', decision.status === 'failed' ? decision.error?.message ?? 'failed' : decision.status);
  fs.writeFileSync(path.join(fixture.worktree, 'repaired.txt'), 'ok\n');
  const candidate = changeRevision(seedGit(fixture.worktree, [
    ['add', 'repaired.txt'], ['commit', '-qm', 'settle the fixture findings'], ['rev-parse', 'HEAD'],
  ]));
  const resolved = applyImplementerCommand(requested, {
    type: 'submit-resolution', respondedAt: '2026-12-04T11:00:00.000Z', resultingRevision: candidate,
    resolutions: findings.map(id => ({ findingId: id, kind: 'fixed' as const, evidence: `Fixed ${id}` })),
  });
  assert.equal(reviewStatus(resolved), 'ready-for-next-round');
  // The repair owes a fresh evidence row stamped with the current round; this is
  // what `px checkpoint record` persists for the settled fix.
  const settled = await fixture.load();
  await store.save({ ...settled, status: 'review', rawStatus: 'review', closedAt: null, review: resolved,
    checkpoints: settled.checkpoints.map(cp => ({ ...cp,
      goalCheck: [...cp.goalCheck, { criterion: 'feature ships', evidence: 'repaired.txt:1', recordedRound: 1 }] })) },
    missionVersion(await fixture.version()));

  const launches: Array<{ round: number; revision: string }> = [];
  setCommandPathProbe(() => '/fixture-agent');
  setLauncherHealthProbe(() => ({ ok: true as const }));
  setWorkflowLaunchPort(({ worktree, prompt }) => ({
    invocation: { command: 'fixture-agent', args: [], options: { cwd: worktree } },
    resultPromise: (async () => {
      assert.match(prompt, /^Mode: review\./m);
      const current = await fixture.load();
      const round = currentReviewRound(current.review!);
      const revision = round.reviewerPolicy?.revision ?? round.subject.revision;
      launches.push({ round: round.number, revision });
      assert.deepEqual(await recordApproval(fixture.slug, { promotion: 'verdict', revision,
        decidedAt: new Date().toISOString(), comment: 'Settled successor approved',
        result: reviewerResultAttribution(round.reviewer, { status: 0 }) }, { missionStore: store, lifecycleService: lifecycle }),
        { outcome: 'recorded' });
      return { status: 0, stdout: '', stderr: '' };
    })(),
  }));

  const review = () => run(['review', fixture.slug], { baseCwd: fixture.worktree, log: capture, error: capture });
  const first = await review();
  assert.equal(first, 0, output.join('\n'));
  const afterFirst = await fixture.load();
  assert.equal(afterFirst.review!.rounds.length, 2, 'the public entry recorded exactly one successor round');
  assert.equal(currentReviewRound(afterFirst.review!).subject.revision, candidate);
  assert.equal(launches.length, 1, 'the reviewer work type launched exactly once');
  assert.equal(launches[0].round, 2);

  // A repeated public review and a repeated --submit leave the single next round.
  const versionAfterFirst = await fixture.version();
  const second = await review();
  assert.equal(second, 0, output.join('\n'));
  const submit = await run(['review', fixture.slug, '--submit'], { baseCwd: fixture.worktree, log: capture, error: capture });
  assert.equal(submit, 0, output.join('\n'));
  const after = await fixture.load();
  assert.equal(after.review!.rounds.length, 2, 'the replay opened no duplicate successor round');
  assert.equal(launches.length, 1, 'each selected work type launched at most once');
  assert.equal(after.status, 'review', 'the replay never advanced the lane');
  assert.equal(currentReviewRound(after.review!).decision?.kind, 'approved');
  assert.equal(after.reviewPreparationPending ?? false, false, 'the submission obligation cleared');
  t.diagnostic(JSON.stringify({ exits: [first, second, submit], rounds: after.review!.rounds.length,
    candidate, launches, versionAfterFirst, versionAfter: await fixture.version() }));
});

test('a red concurrent gate leads to one repair and re-review before human approval (TASK-2620, PX-0079)', async t => {
  const fixture = await openRepairFixture({ slug: 'px-2621', state: 'approved-review', recordBaseline: true,
    configuredVerification: false, verificationPolicy: fixturePolicyBinding() });
  t.after(() => fixture.close());
  reuseFixtureGitReads(t, fixture.worktree, fixture.repo);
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
  // Persist the successor at the boundary proved by the stale-approval case.
  const initialCandidate = changeReviewedFeature(fixture.worktree);
  const supersededAt = new Date().toISOString();
  const superseded = recordApprovalSuperseded(originalMission.review!, {
    supersedingRevision: initialCandidate, supersededAt, recordedBy: 'px review',
  });
  const freshReview = revokeApprovedDecision(superseded, currentReviewRound(superseded).number, {
    revokedAt: supersededAt, revokedBy: 'operator', reason: 'The reviewed patch changed',
    cause: { kind: 'stale-approval' },
  }, { kind: 'stale', revision: initialCandidate });
  await store.save({ ...originalMission, review: freshReview }, original.version);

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
        if (prompts.review.length === 1) { assert.equal(round.subject.revision, initialCandidate); }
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
  assert.equal(mission.review!.rounds.length, freshReview.rounds.length + 1,
    `the repaired revision opens one re-review\n${output.join('\n')}`);
  assert.deepEqual(mission.review!.rounds[0], freshReview.rounds[0],
    'the repair preserves the withdrawn approval, its candidate and its provenance');
  assert.equal(mission.review!.rounds[1]?.subject.revision, initialCandidate);
  assert.equal(prompts.repair.length, 1, 'the bounded repair budget attempted one repair');
  assert.equal(prompts.review.length, 2, 'the repaired revision received one independent re-review');
  const repairedRound = currentReviewRound(mission.review!);
  const gate = readIntegrationGateResult(fixture.worktree);
  assert.equal(gate?.status, 'passed', 'the real gate passed after the committed repair');
  assert.equal(gate.revision, repairedRound.subject.revision, 'the gate and re-review judged the same repaired revision');
  assert.ok(store.checkpointHistory, 'the production store must expose checkpoint history');
  const history = await store.checkpointHistory(mission.id);
  assert.deepEqual(history.find(version => version.checkpoint.name === 'CP-1')?.checkpoint.goalCheck,
    originalMission.checkpoints.find(cp => cp.name === 'CP-1')?.goalCheck,
    'the new evidence leaves the earlier implementation checkpoint in history (TASK-2695)');
  assert.equal(mission.checkpoints.some(cp => cp.repair), false,
    'the successor uses normal policy repair without retaining an integration incident');
  assert.equal(reviewStatus(mission.review!), 'approved', 'the repaired revision was re-reviewed and approved');
  assert.equal(code, 0, 'the run stops cleanly without failing');
  assert.equal(mission.status, 'review', 'the re-approved mission waits for human review');
  assert.equal(events.at(-1)?.to_status, 'review', 'agent approval cannot advance the lane');

  // AC3: the repair agent sees the failed candidate, check and captured output.
  const repair = prompts.repair.join('\n');
  assert.match(repair, new RegExp(initialCandidate), 'the repair prompt names the candidate that failed its tests');
  assert.match(repair, /Integration tests run \S+ failed on/, 'the repair prompt carries the failed policy tests join');
  assert.match(repair, /repaired\.txt is missing/, 'the repair prompt carries the captured gate output');
  // AC6: the re-review uses the normal reviewer contract and names the repaired interdiff.
  const review = prompts.review[1];
  assert.notEqual(repairedRound.subject.revision, initialCandidate, 'the re-reviewed round names the repaired commit');
  assert.match(review, /fullReviewArtifact/, 'the re-review points to the complete prior audit trail');
  assert.ok(review.includes(`git diff ${repairedRound.subject.baseline}..HEAD`), 'the re-review prompt names the repaired diff baseline');
});

test('public review resumes a completed tests repair with the provider disabled (TASK-2878)', async t => {
  const gateCommand = "mkdir -p .workflow && printf 'run\\n' >> .workflow/repair-gate-runs";
  const fixture = await openRepairFixture({ slug: 'px-2878', gateCommand, recordBaseline: true,
    verificationPolicy: fixturePolicyBinding() });
  t.after(() => fixture.close());
  reuseFixtureGitReads(t, fixture.worktree, fixture.repo);
  const { store, lifecycle } = await createMissionAuthority(fixture.worktree);
  const base = fixture.git(fixture.repo, ['rev-parse', 'main']);
  const initial = await fixture.load();
  await store.save({ ...initial, status: 'active', rawStatus: 'active', closedAt: null }, missionVersion(await fixture.version()));
  fs.writeFileSync(path.join(fixture.worktree, 'feature.txt'), 'repaired after tests failed\n');
  const candidate = seedGit(fixture.worktree, [['commit', '-qam', 'repair failed tests'], ['rev-parse', 'HEAD']]);
  await recordTestsRepair(store, fixture.slug, fixture.worktree, fixture.approvedRevision, candidate, { command: gateCommand, gateKey: 'unit' });

  const launches: Array<{ round: number; revision: string }> = [];
  setCommandPathProbe(() => '/fixture-agent');
  setLauncherHealthProbe(() => ({ ok: true as const }));
  setWorkflowLaunchPort(({ worktree, prompt }) => ({
    invocation: { command: 'fixture-agent', args: [], options: { cwd: worktree } },
    resultPromise: (async () => {
      assert.match(prompt, /^Mode: review\./m);
      const mission = await fixture.load();
      assert.equal(mission.status, 'review');
      assert.equal(mission.reviewPreparationPending, undefined);
      const round = currentReviewRound(mission.review!);
      assert.equal(round.decision, null);
      const revision = round.reviewerPolicy?.revision ?? round.subject.revision;
      launches.push({ round: round.number, revision });
      const result = await recordApproval(fixture.slug, { promotion: 'verdict', revision,
        decidedAt: new Date().toISOString(), comment: 'Repaired patch approved',
        result: reviewerResultAttribution(round.reviewer, { status: 0 }) }, { missionStore: store, lifecycleService: lifecycle });
      assert.deepEqual(result, { outcome: 'recorded' });
      return { status: 0, stdout: '', stderr: '' };
    })(),
  }));
  t.after(() => { setWorkflowLaunchPort(null); setCommandPathProbe(null); setLauncherHealthProbe(null); });

  const output: string[] = [];
  const capture = (...args: unknown[]) => { output.push(format(...args)); return ''; };
  const logger = setLogger({ log: capture, error: capture });
  t.after(() => setLogger(logger));
  const review = () => run(['review', fixture.slug], { baseCwd: fixture.worktree, operatorInvocation: false, log: capture, error: capture });
  const first = await review();
  assert.equal(first, 0, output.join('\n'));
  const gate = readIntegrationGateResult(fixture.worktree);
  const second = await review();
  assert.equal(second, 0, output.join('\n'));
  assert.deepEqual(readIntegrationGateResult(fixture.worktree), gate);
  assert.match(output.join('\n'), /Started agent review, integration tests, and the human review request together/);

  const mission = await fixture.load();
  const rounds = mission.review!.rounds;
  assert.equal(rounds.length, 2);
  assert.deepEqual(launches, [{ round: 2, revision: candidate }]);
  assert.equal(rounds[0].decision?.kind, 'approved');
  assert.equal(rounds[0].decision.revocation?.cause?.kind, 'completed-tests-repair');
  assert.equal(rounds[1].subject.revision, candidate);
  assert.equal(rounds[1].decision?.kind, 'approved');
  assert.equal(rounds[1].decision.revision, candidate);
  assert.ok(gate?.status === 'passed');
  assert.equal(gate.revision, candidate);
  assert.equal(fs.readFileSync(path.join(fixture.worktree, '.workflow/repair-gate-runs'), 'utf8'), 'run\n');
  const lanes = (await fixture.laneEvents()).map(row => ({ ...row }));
  assert.deepEqual(lanes.filter(event => event.from_status === 'active' && event.to_status === 'review'),
    [{ from_status: 'active', to_status: 'review', trigger: 'revoke-approval' }]);
  assert.equal(fixture.git(fixture.repo, ['rev-parse', 'main']), base);
  t.diagnostic(JSON.stringify({ exits: [first, second], lanes, launches, candidate, verdict: rounds[1].decision.kind,
    gate: { id: gate.gateRunId, verdict: gate.status }, baseUnchanged: base }));
});

test('review-owned gate repair withdraws the prior approval and continues on the repaired round (PX-0082.04)', async t => {
  const fixture = await openRepairFixture({ slug: 'px-97781', state: 'approved-review', recordBaseline: true,
    configuredVerification: false, verificationPolicy: fixturePolicyBinding(),
    gateCommand: 'echo run >> ../gate-runs; test -f repaired.txt || { echo "AssertionError: missing repair" >&2; exit 1; }' });
  t.after(() => fixture.close());
  reuseFixtureGitReads(t, fixture.worktree, fixture.repo);
  // The in-process fake agent binds its `px resolve` submission through the launch's
  // response identity. A host-inherited PARALLIX_REVIEW_RESPONSE_ID would submit
  // under an unrelated identity and the workflow would miss the handoff (PX-0082.04).
  const inheritedResponseId = process.env.PARALLIX_REVIEW_RESPONSE_ID;
  delete process.env.PARALLIX_REVIEW_RESPONSE_ID;
  t.after(() => {
    if (inheritedResponseId === undefined) { delete process.env.PARALLIX_REVIEW_RESPONSE_ID; }
    else { process.env.PARALLIX_REVIEW_RESPONSE_ID = inheritedResponseId; }
  });
  const output: string[] = [];
  const capture = (line: unknown) => { const text = String(line); output.push(text); return text; };
  const logger = setLogger({ log: capture, error: capture });
  t.after(() => setLogger(logger));
  setCommandPathProbe(() => '/fixture-agent');
  setLauncherHealthProbe(() => ({ ok: true as const }));
  t.after(() => { setWorkflowLaunchPort(null); setCommandPathProbe(null); setLauncherHealthProbe(null); });
  // The fake agent shares the fixture's Mission authority, as the reviewer already does.
  const { store, lifecycle } = await createMissionAuthority(fixture.worktree);
  const recordCheckpoint = createCheckpointCommand(new MissionCheckpointService(store, checkpointEvidenceReferences()),
    () => fixture.slug, fixture.worktree);
  const resolveRepair = createResolveCommand({
    ...reviewVerbPorts({ rootDir: fixture.worktree, configuration: resolveConfiguration(process.env), mission: { store, lifecycle } }),
    // The launcher already selected this checkout for the fake implementer.
    resolveExecutionContext: slug => {
      assert.equal(slug, fixture.slug);
      return { ok: true, context: { missionId: slug, missionWorktree: fixture.worktree, missionBranch: `mission/${slug}`,
        baseWorktree: fixture.repo, baseBranch: 'main' } };
    },
  });
  const original = await fixture.load();
  const baseHead = original.review!.rounds[0].subject.baseline;
  assert.ok(baseHead);
  const launches: string[] = [];
  let repairedRevision: string | undefined;
  setWorkflowLaunchPort(({ prompt, worktree }) => ({
    invocation: { command: 'fixture-agent', args: [], options: { cwd: worktree } },
    resultPromise: (async () => {
      const current = await fixture.load();
      const round = current.review!.rounds.at(-1)!;
      if (/^Mode: review\./m.test(prompt)) {
        launches.push('review');
        assert.equal(current.status, 'review');
        assert.equal(round.number, 2);
        assert.equal(round.decision, null);
        assert.ok(repairedRevision);
        assert.equal(round.subject.revision, repairedRevision);
        const result = await recordApproval(fixture.slug, {
          comment: 'Repair verified', decidedAt: new Date().toISOString(), revision: repairedRevision,
          promotion: 'verdict', result: reviewerResultAttribution(round.reviewer, { status: 0 }),
        }, { missionStore: store, lifecycleService: lifecycle });
        assert.deepEqual(result, { outcome: 'recorded' });
      } else {
        launches.push('repair');
        assert.equal(worktree, fixture.worktree);
        assert.equal(current.status, 'review');
        assert.equal(round.number, 1);
        assert.equal(round.decision?.kind, 'approved');
        assert.match(prompt, /AssertionError: missing repair/);
        assert.equal(fs.readFileSync(path.join(fixture.root, 'gate-runs'), 'utf8'), 'run\n');
        // The rendered repair instruction assigns the configured run to Parallix (px-0092.02).
        assert.match(prompt, /Parallix runs the configured integration verification after you submit; do not run it yourself/);
        const checkpoints = current.checkpoints.filter(checkpoint => checkpoint.repair?.testsAction);
        assert.deepEqual(checkpoints.map(checkpoint => checkpoint.repair?.gateKey), ['unit']);
        const [repair] = checkpoints;
        assert.ok(prompt.includes(`${repair.name} — unit`));
        fs.writeFileSync(path.join(fixture.worktree, 'repaired.txt'), 'ok\n');
        repairedRevision = seedGit(fixture.worktree, [['add', 'repaired.txt'], ['commit', '-qm', 'repair'], ['rev-parse', 'HEAD']]);
        await recordCheckpoint(['record', '--slug', fixture.slug, '--name', repair.name,
          '--criterion', 'feature ships', '--evidence', 'repaired.txt', '--next', 'Return to verification']);
        await resolveRepair(['--slug', fixture.slug, '--actor', round.implementer,
          '--finding', 'TESTS', '--fixed', 'Committed repaired.txt']);
      }
      return { status: 0, stdout: '', stderr: '' };
    })(),
  }));

  const code = await run(['review', fixture.slug], {
    baseCwd: fixture.worktree, operatorInvocation: false, log: capture, error: capture,
  });
  const settled = await fixture.load();
  assert.equal(code, 0, output.join('\n'));
  assert.ok(output.some(line => line.includes(`Submitted 1 resolution(s) for ${fixture.slug} (round 1).`)));
  assert.deepEqual(launches, ['repair', 'review'], output.join('\n'));
  assert.equal(settled.status, 'review');
  assert.equal(settled.review?.rounds.length, 2);
  const [superseded, fresh] = settled.review!.rounds;
  assert.equal(superseded.decision?.kind, 'approved');
  assert.equal(superseded.decision?.revision, fixture.approvedRevision);
  assert.equal(superseded.decision?.revocation?.cause?.kind, 'stale-approval');
  assert.equal(fresh.decision?.kind, 'approved');
  assert.equal(fresh.decision?.revision, repairedRevision);
  const tested = readIntegrationGateResult(fixture.worktree);
  assert.equal(tested?.revision, repairedRevision);
  const checkpoints = settled.checkpoints.filter(checkpoint => checkpoint.repair);
  assert.deepEqual(checkpoints.map(checkpoint => checkpoint.repair?.gateKey), ['unit']);
  const [repair] = checkpoints;
  const proof = verifiedPolicyTestsReceipt(repair);
  assert.ok(proof?.execution.producer === 'policy-tests-gate-run');
  assert.equal(proof.execution.gateKey, 'unit');
  assert.equal(proof.execution.id, tested?.gateRunId);
  assert.equal(proof.verifiedOccurrence.checkpoint, repair.name);
  assert.equal(fs.readFileSync(path.join(fixture.root, 'gate-runs'), 'utf8'), 'run\nrun\n');
  assert.equal(fixture.git(fixture.repo, ['rev-parse', 'main']), baseHead);
  t.diagnostic(`review exit=${code}; one implementer after the red run; round 2 approved after a fresh tests selection`);
});

test('persisted declared check resumes but cannot substitute for missing test repair evidence (TASK-2859.12, TASK-2877.01)', async (t) => {
  // The gate records each run outside the worktree, so the count proves who started it without dirtying the checkout.
  const gateRuns = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'px-gate-runs-')), 'runs.log');
  t.after(() => fs.rmSync(path.dirname(gateRuns), { recursive: true, force: true }));
  // Use a DB-owned mission so review submission leaves the tested HEAD in place.
  const fixture = await openRepairFixture({ slug: 'px-2819', gateCommand: `echo run >> '${gateRuns}'`,
    verificationPolicy: fixturePolicyBinding() });
  t.after(() => fixture.close());
  t.after(() => { setWorkflowLaunchPort(null); setCommandPathProbe(null); setLauncherHealthProbe(null); });
  const original = await fixture.load();
  const baseHead = fixture.git(fixture.repo, ['rev-parse', 'main']);
  fs.writeFileSync(path.join(fixture.worktree, 'repaired.txt'), 'restart repair\n');
  seedGit(fixture.worktree, [['add', 'repaired.txt'], ['commit', '-m', 'repair before restart']]);
  const repairedRevision = fixture.git(fixture.worktree, ['rev-parse', 'HEAD']);
  // The declared check and the integration failure are independent evidence.
  // Policy may select repair for this candidate's failed run, whose case output is missing.
  const gate = loadPhaseGates(fixture.worktree, 'preIntegration')[0];
  const failedRun = await createIntegrationVerificationEvidencePort(resolveConfiguration(process.env))
    .start(fixture.worktree, [gate], { missionId: original.id, operatorInvocation: false });
  assert.ok(failedRun);
  await failedRun.complete([{ key: gate.key, command: gate.command, exitCode: 1 }], 'failed');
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
      assert.fail('an unverified test failure must stop before any reviewer launches');

    })(),
  }));
  const code = await integrate(fixture.slug, fixture.worktree);
  assert.equal(code, 1, output.join('\n'));
  const restarted = await fixture.load();
  assert.equal(repairs, 1, 'the review entry runs the actionable retained repair first');
  assert.equal(reviews, 0);
  assert.equal(restarted.checkpoints.find(checkpoint => checkpoint.name === 'CP-2')?.repair?.verified, true);
  assert.equal(restarted.status, 'review');
  assert.equal(reviewStatus(restarted.review!), 'human-intervention', output.join('\n'));
  assert.equal(currentReviewRound(restarted.review!).decision, null);
  assert.equal(currentReviewRound(restarted.review!).subject.revision, repairedRevision, 'the failed run belongs to the submitted candidate');
  assert.equal(fs.existsSync(gateRuns), false, 'the selected repair starts no integration gate');
  assert.equal(fixture.git(fixture.repo, ['rev-parse', 'main']), baseHead, 'restart never lands the repair');
  assert.equal(fixture.git(fixture.worktree, ['status', '--porcelain']), '');
  assert.match(output.join('\n'), /No retained integration failure with case output/);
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
  assert.match(output.join('\n'), /needs current passing tests, human approval.*px integrate will run the integration tests, record the operator approval and land/,
    'dry-run predicts the operator fast path the real run takes (task-2894)');
  assert.equal(gateRun, null, 'dry-run records no integration gate run');
  assert.equal(rows.length, 0, 'dry-run records no tests action');
  assert.equal(mission.status, 'integration');
  assert.equal(fixture.git(fixture.repo, ['rev-parse', 'main']), baseBefore, 'dry-run does not land');
});

test('plain review supplies missing tests and repeat review retains approval and green tests before integrate dry-run (wr-green-approval-no-test-record, PX-0079, PX-0081)', async t => {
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
  const mission = await fixture.load();
  const rounds = mission.review!.rounds;
  assert.equal(reviewStatus(mission.review!), 'approved');
  assert.equal(readIntegrationGateResult(fixture.worktree), null);

  const output: string[] = [];
  const log = (...args: unknown[]) => { output.push(format(...args)); return ''; };
  const previousLogger = setLogger({ log, error: log });
  t.after(() => setLogger(previousLogger));
  const runCommand = (args: string[]) => run(args, { baseCwd: fixture.worktree, log, error: log });
  assert.equal(await runCommand(['review', slug]), 0, output.join('\n'));
  const recorded = readIntegrationGateResult(fixture.worktree);
  assert.equal(recorded?.status, 'passed', output.join('\n'));
  assert.equal(recorded?.revision, fixture.approvedRevision);
  assert.ok(recorded?.gateRunId);
  output.length = 0;
  assert.equal(await runCommand(['review', slug]), 0, output.join('\n'));
  assert.doesNotMatch(output.join('\n'),
    /stood down the approval|Reviewer approval recorded|Repository gate \(integration\): .* started/);
  const rereviewed = await fixture.load();
  assert.equal(reviewStatus(rereviewed.review!), 'approved');
  assert.deepEqual(rereviewed.review!.rounds, rounds, 'repeat review preserves the stored approval and round');
  assert.deepEqual(readIntegrationGateResult(fixture.worktree), recorded);

  assert.equal(await runCommand(['review', slug, '--submit-review', 'approve']), 0, output.join('\n'));
  assert.equal(await runCommand(['integrate', slug, '--dry-run']), 0, output.join('\n'));
  assert.ok(fs.existsSync(fixture.worktree));
  assert.equal(fixture.git(fixture.repo, refs), before);
  assert.equal(fs.existsSync(path.join(fixture.repo, '.git', 'post-integrate-ran')), false);
});

test('public integrate lands with the original tests after a clean rebase and version hook (wr-proof-lost-on-landing-rebase)', async t => {
  const artifact = reviewJoinPolicyArtifact();
  // The pre-fix policy admitted the original revision, then lost its evidence after the hook.
  artifact.vectors.push({ action: 'merge', values: artifact.states.map(() => 10) });
  const fixture = await openRepairFixture({
    slug: 'px-97777',
    recordBaseline: true,
    gateCommand: 'test -f feature.txt && echo unit >> "../gate-runs"',
    extraGates: [{ key: 'types', command: 'test -f package-lock.json && echo types >> "../gate-runs"', order: 2 }],
    preCommitCommand: 'git rev-parse HEAD > ../rebased-head && bash scripts/bump-version.sh',
    baseFiles: {
      'package.json': `${JSON.stringify({ version: '1.0.0' }, null, 2)}\n`,
      'package-lock.json': `${JSON.stringify({ version: '1.0.0', packages: { '': { version: '1.0.0' } } }, null, 2)}\n`,
      'scripts/bump-version.sh': fs.readFileSync(path.resolve('scripts/bump-version.sh'), 'utf8'),
    },
    verificationPolicy: { artifact: 'config/time-policy.json', content: JSON.stringify(artifact) },
  });
  t.after(() => fixture.close());
  const { repo, worktree, slug, approvedRevision, git } = fixture;
  reuseFixtureGitReads(t, worktree, repo);
  const output: string[] = [];
  const capture = (line: unknown) => { const text = String(line); output.push(text); return text; };
  const previousLogger = setLogger({ log: capture, error: capture });
  t.after(() => setLogger(previousLogger));
  let launches = 0;
  setWorkflowLaunchPort(() => { launches++; throw new Error('covered landing must not launch an agent'); });
  t.after(() => setWorkflowLaunchPort(null));

  const original = await recordOriginalTests(fixture, resolveConfiguration(process.env));
  assert.deepEqual(original.outcomes.map(({ key, exitCode }) => [key, exitCode]), [['unit', 0], ['types', 0]]);
  const before = await fixture.load();
  assert.equal(before.status, 'integration');
  assert.equal(reviewStatus(before.review!), 'approved');

  fs.writeFileSync(path.join(repo, 'upstream.txt'), 'base advanced\n');
  const advanced = seedGit(repo, [['add', 'upstream.txt'], ['commit', '-qm', 'advance main'], ['rev-parse', 'HEAD']]);
  const code = await run(['integrate', slug], { baseCwd: worktree, log: capture, error: capture });
  assert.equal(code, 0, output.join('\n'));
  const landed = await fixture.load();
  assert.equal(landed.status, 'done', output.join('\n'));
  assert.deepEqual(landed.review, before.review, 'the original review round and decision survive');
  assert.equal(launches, 0);
  assert.deepEqual((await fixture.laneEvents()).map(event => [event.from_status, event.to_status]), [['integration', 'done']]);

  const rebased = fs.readFileSync(path.join(fixture.root, 'rebased-head'), 'utf8').trim();
  assert.notEqual(rebased, approvedRevision);
  assert.equal(git(repo, ['rev-parse', `${rebased}^`]), advanced, 'the version hook saw the rebased revision');
  assert.equal(JSON.parse(git(repo, ['show', `${rebased}:package.json`])).version, '1.0.0');
  assert.match(output.join('\n'), new RegExp(`2 integration test\\(s\\) passed in recorded run ${original.gateRunId}`));
  assert.equal(fs.readFileSync(path.join(fixture.root, 'gate-runs'), 'utf8'), 'unit\ntypes\n');
  assert.equal(git(repo, ['rev-parse', 'main^']), advanced, 'exactly one squash advances main');
  assert.deepEqual(git(repo, ['diff', '--name-only', advanced, 'main']).split('\n'), ['feature.txt', 'package-lock.json', 'package.json']);
  assert.equal(JSON.parse(git(repo, ['show', 'main:package.json'])).version, '1.0.1');
  const lock = JSON.parse(git(repo, ['show', 'main:package-lock.json']));
  assert.deepEqual(lock, { version: '1.0.1', packages: { '': { version: '1.0.1' } } });
});

test('public integrate retains the tested receipt through approval and Backlog closeout despite obsolete retention debt (wr-approval-retention-shadow-authority)', async t => {
  const fixture = await openRepairFixture({ slug: 'task-97777', state: 'approved-review',
    gateCommand: 'test -f feature.txt && echo unit >> ../gate-runs', verificationPolicy: fixturePolicyBinding() });
  t.after(() => fixture.close());
  const { repo, worktree, slug, git, approvedRevision } = fixture;
  const output: string[] = [];
  const capture = (message: unknown) => { const text = String(message); output.push(text); return text; };
  const previousLogger = setLogger({ log: capture, error: capture });
  t.after(() => setLogger(previousLogger));
  let launches = 0;
  setWorkflowLaunchPort(() => { launches++; return assert.fail('the approved shortcut must not start an agent'); });
  t.after(() => setWorkflowLaunchPort(null));
  const services = await createMissionApplicationServices(worktree);
  const configuration = resolveConfiguration(process.env);
  const tests = await runPolicyTestsAction(slug, {
    configuration, preparedRevision: approvedRevision,
    executionContext: { missionId: slug, missionWorktree: worktree, missionBranch: `mission/${slug}`, baseWorktree: repo, baseBranch: 'main' },
    missionServicesFn: async () => services,
  });
  assert.ok(tests.kind === 'completed' && tests.verdict === 'passed', JSON.stringify(tests));
  const before = await fixture.load();
  assert.equal(before.status, 'review');
  assert.equal(reviewStatus(before.review!), 'approved');
  await fixture.database.execute(
    'UPDATE mission_review_rounds SET integration_repair_assessment = ? WHERE mission_id = ? AND position = 0',
    [JSON.stringify({ assessedAt: '2026-11-23T23:43:27.666Z', approvedRevision,
      candidateRevision: approvedRevision, failedGate: 'unit', outcome: 'pending' }), before.id],
  );

  const code = await run(['integrate', slug], { baseCwd: worktree, log: capture, error: capture });
  assert.equal(code, 0, output.join('\n'));
  const landed = await fixture.load();
  assert.equal(landed.status, 'done');
  assert.deepEqual(landed.review, before.review, 'operator approval preserves the recorded agent decision');
  assert.equal(launches, 0);
  assert.deepEqual((await fixture.laneEvents()).map(event => [event.from_status, event.to_status]),
    [['review', 'integration'], ['integration', 'done']]);
  const passes = await services.operationalHistory!.loadAllByTypeForMission(HUMAN_REVIEW_PASS_EVENT, before.id);
  assert.deepEqual(passes.map(pass => JSON.parse(pass.eventData).revision), [approvedRevision]);
  assert.match(output.join('\n'), /Promoted Backlog status from review to approved/);
  assert.ok(output.join('\n').includes(`passed in recorded run ${tests.evidence.gateRunId}`));
  assert.equal(fs.readFileSync(path.join(fixture.root, 'gate-runs'), 'utf8'), 'unit\n');
  assert.equal(git(repo, ['show', 'main:feature.txt']), 'approved feature');
});


function openConflictRebaseFixture(slug: string): ReturnType<typeof openRepairFixture> {
  return openRepairFixture({ slug, recordBaseline: true,
    gateCommand: 'test -f feature.txt && echo unit >> ../gate-runs', verificationPolicy: fixturePolicyBinding(),
    baseFiles: { 'contract.txt': 'base contract\n' }, featureFiles: { 'contract.txt': 'mission contract\n' } });
}

function stageResolvedConflict({ repo, worktree, slug, git }: Awaited<ReturnType<typeof openRepairFixture>>): void {
  fs.appendFileSync(path.join(worktree, 'backlog', 'tasks', `${slug} - Fixture.md`), '\nReady for integration.\n');
  git(worktree, ['commit', '-qam', 'backlog transition']);
  fs.writeFileSync(path.join(repo, 'feature.txt'), 'approved feature\n');
  fs.writeFileSync(path.join(repo, 'contract.txt'), 'upstream contract\n');
  seedGit(repo, [['add', '.'], ['commit', '-qm', 'upstream absorbs feature and changes contract']]);
  assert.throws(() => git(worktree, ['rebase', 'main']));
  assert.equal(git(worktree, ['diff', '--name-only', '--diff-filter=U']), 'contract.txt');
  fs.writeFileSync(path.join(worktree, 'contract.txt'), 'resolved contract\n');
  git(worktree, ['add', 'contract.txt']);
}

test('policy replay and integration admit the same evidence after completed conflict rebase and no-op retry (TASK-2879)', async t => {
  const slug = 'task-2879';
  const fixture = await openConflictRebaseFixture(slug);
  t.after(() => fixture.close());
  const { repo, worktree, git, approvedRevision, database } = fixture;
  reuseFixtureGitReads(t, worktree, repo);
  const output: string[] = [];
  const capture = (value: unknown) => { output.push(String(value)); return ''; };
  const previousLogger = setLogger({ log: capture, error: capture });
  t.after(() => setLogger(previousLogger));
  const runCommand = (args: string[]) => run(args, { baseCwd: worktree, log: capture, error: capture });
  const configuration = resolveConfiguration(process.env);
  const mission = await fixture.load();
  const tested = await recordOriginalTests(fixture, configuration);
  const originalReceipt = readIntegrationGateResult(worktree);
  assert.equal(originalReceipt?.gateRunId, tested.gateRunId);
  const history = new OperationalHistoryService(new SqliteOperationalHistoryRepository(database));
  await recordHumanReviewPass(mission, approvedRevision, 'Original operator approval', pass => history.recordHumanReviewPass(pass));
  const humanRows = () => history.loadAllByTypeForMission(HUMAN_REVIEW_PASS_EVENT, mission.id);
  const originalHuman = await humanRows();
  assert.equal(originalHuman.length, 1);

  stageResolvedConflict(fixture);
  assert.equal(await runCommand(['rebase', slug]), 0, output.join('\n'));
  const candidate = git(worktree, ['rev-parse', 'HEAD']);
  assert.notEqual(candidate, approvedRevision);

  const store = new SqliteMissionStore(database);
  const loaded = await store.load(mission.id);
  assert.equal(loaded.kind, 'found');
  assert.deepEqual(loaded.mission.review, mission.review, 'new rebases do not record false supersessions');
  const legacyReview = recordApprovalSuperseded(mission.review!, {
    supersedingRevision: candidate, supersededAt: new Date().toISOString(), recordedBy: 'px rebase',
  });
  await store.save({ ...loaded.mission, review: legacyReview }, loaded.version);

  const replay = () => createVerificationPolicyReaders(repo, configuration, {
    db: database, store: new SqliteMissionStore(database), history,
    lifecycle: new SqliteBoardLaneEventRepository(database), repositoryId: mission.repositoryId,
  }).readHistoryFor(slug);
  const first = await replay();
  assert.ok(first.ok, JSON.stringify(first));
  assert.equal(first.tests, 'passed');
  assert.deepEqual([...first.record.passed].sort(), ['agent', 'human', 'tests']);
  assert.deepEqual(first.record.failed, []);
  assert.equal(await runCommand(['rebase', slug]), 0, output.join('\n'));
  assert.equal(git(worktree, ['rev-parse', 'HEAD']), candidate);
  assert.deepEqual(await replay(), first);
  assert.equal(await runCommand(['integrate', slug, '--dry-run']), 0, output.join('\n'));
  assert.match(output.join('\n'), new RegExp(`passed in recorded run ${originalReceipt?.gateRunId}`));
  assert.deepEqual((await fixture.load()).review, legacyReview, 'the recovered approval keeps its audit trail');
  assert.deepEqual(await humanRows(), originalHuman);
  assert.deepEqual(readIntegrationGateResult(worktree), originalReceipt);
  assert.equal(fs.readFileSync(path.join(fixture.root, 'gate-runs'), 'utf8'), 'unit\n');
});

test('an edit after a completed conflict rebase records approval staleness once (TASK-2879)', async t => {
  const slug = 'task-2879';
  const fixture = await openConflictRebaseFixture(slug);
  t.after(() => fixture.close());
  const { worktree, git, approvedRevision, database } = fixture;
  const output: string[] = [];
  const capture = (value: unknown) => { output.push(String(value)); return ''; };
  const previousLogger = setLogger({ log: capture, error: capture });
  t.after(() => setLogger(previousLogger));
  const mission = await fixture.load();
  // The direct identity check below reads the receipt produced by the post-rewrite recorder.
  ensureRebaseCompletionRecorder(worktree, { writeJson });
  stageResolvedConflict(fixture);
  assert.equal(await run(['rebase', slug], { baseCwd: worktree, log: capture, error: capture }), 0, output.join('\n'));
  const candidate = git(worktree, ['rev-parse', 'HEAD']);
  assert.notEqual(candidate, approvedRevision);

  const store = new SqliteMissionStore(database);
  const loaded = await store.load(mission.id);
  assert.equal(loaded.kind, 'found');
  const legacyReview = recordApprovalSuperseded(mission.review!, {
    supersedingRevision: candidate, supersededAt: new Date().toISOString(), recordedBy: 'px rebase',
  });
  await store.save({ ...loaded.mission, review: legacyReview }, loaded.version);
  assert.deepEqual(missionApprovalCoverage(legacyReview, createGitChangeIdentity(worktree)), {
    kind: 'covers', round: 1, approvedRevision,
  });

  fs.appendFileSync(path.join(worktree, 'contract.txt'), 'substantive edit outside rebase\n');
  const edited = seedGit(worktree, [['commit', '-qam', 'substantive edit'], ['rev-parse', 'HEAD']]);
  // The candidate is fixed for the remaining assertions. Only SQLite changes.
  const identity = createGitChangeIdentity(worktree, new VerificationReadSnapshot().git);
  assert.deepEqual(missionApprovalCoverage(legacyReview, identity), { kind: 'stale', round: 1,
    approvedRevision, landedRevision: edited, recorded: null });
  const record = () => recordBranchMove({ store, slug, identity, landedRevision: edited, movedFrom: candidate,
    recordedBy: 'px rebase', occurredAt: '2026-11-29T10:00:00.000Z' });
  const newlyRecorded = await record();
  assert.equal(newlyRecorded.outcome, 'recorded');
  assert.equal(newlyRecorded.outcome === 'recorded' && newlyRecorded.coverage.recorded?.supersedingRevision, edited);
  const version = await fixture.version();
  assert.deepEqual(await record(), newlyRecorded);
  assert.equal(await fixture.version(), version);
  const decision = (await fixture.load()).review?.rounds[0].decision;
  assert.equal(decision?.kind, 'approved');
  assert.equal(decision.revision, approvedRevision);
  assert.equal(decision.supersession?.supersedingRevision, edited);
  const legacyDecision = legacyReview.rounds[0].decision;
  assert.equal(legacyDecision?.kind, 'approved');
  assert.deepEqual(decision.priorSupersessions, [legacyDecision.supersession]);
});
