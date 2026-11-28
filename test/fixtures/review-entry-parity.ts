// Entry-point parity: the CLI and the board enter review through the same
// application owner, so each scenario must leave identical durable results.
// Git, shell checks and SQLite are real; only the agent launcher is doubled.
import { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { missionVersion } from '../../src/application/domain-ports.js';
import { MissionLifecycleService } from '../../src/application/mission-lifecycle-service.js';
import { MissionCheckpointService } from '../../src/application/mission-checkpoint-service.js';
import { SqliteMissionStore } from '../../src/adapters/sqlite/mission-store.js';
import { readIntegrationGateResult, readIntegrationGateRun } from '../../src/adapters/verification/integration-verification-proof.js';
import { resolveConfiguration } from '../../src/composition/config.js';
import type { Mission } from '../../src/domain/mission.js';
import { requestReviewIntervention, reviewFindingId } from '../../src/domain/review.js';
import { HUMAN_REVIEW_WITHDRAWAL_EVENT, REVIEW_START_DECISION_EVENT } from '../../src/application/verification-policy/review-start-decision.js';
import { setLogger } from '../../src/application/presentation/cli-format.js';
import { run as runCli } from '../../src/composition/create-cli.js';
import { setCommandPathProbe, setLauncherHealthProbe, setWorkflowLaunchPort } from '../../src/adapters/agents/agents.js';
import { recordApproval, recordImplementerResolution, recordRequestedChanges, reviewFindingsFromMessage } from '../../src/adapters/review/review-round.js';
import { reviewerResultAttribution } from '../../src/adapters/review/reviewer-result-attribution.js';
import { openRepairFixture, fixturePolicyBinding, type RepairFixture } from '../lib/integration-repair-fixture.js';
import { enterReviewVia } from './review-repair-recovery.js';
import { seedGit } from './git-repository.js';

export type ParityScenario = "first-review preparation" | 'interrupted-pending-review' | 'findings-request' | 'findings-resolution' | 'human-intervention' | 'already-approved';

export interface ParityOutcome {
  readonly code: number;
  readonly mission: Mission;
  readonly launches: readonly string[];
  readonly laneEvents: ReadonlyArray<{ from_status: string | null; to_status: string; trigger: string }>;
  readonly messages: string;
  /** Status of the integration gate-run evidence left in the checkout; null when none was written. */
  readonly gateRunStatus: string | null;
}

export interface ConcurrentPolicyOutcome extends ParityOutcome {
  readonly startsBeforeVerdict: readonly string[];
  readonly withdrawals: number;
  readonly jointRepairPrompt: string | null;
}

async function approveThroughDecisionOwner(fixture: RepairFixture, store: SqliteMissionStore,
  reviewer: string, revision: string): Promise<void> {
  const approved = await recordApproval(fixture.slug, {
    comment: 'fixture verdict', decidedAt: new Date().toISOString(),
    expectedVersion: await fixture.version(), revision, promotion: 'verdict',
    result: reviewerResultAttribution(reviewer, { status: 0 }),
  }, { missionStore: store });
  assert.deepEqual(approved, { outcome: 'recorded' });
}

async function requestChangesThroughDecisionOwner(fixture: RepairFixture, store: SqliteMissionStore,
  reviewer: string, revision: string, finding = '## F1: Needs a fix', comment = 'fixture verdict'): Promise<void> {
  const requested = await recordRequestedChanges(fixture.slug, {
    findings: reviewFindingsFromMessage(finding), comment, decidedAt: new Date().toISOString(),
    expectedVersion: await fixture.version(), revision,
    result: reviewerResultAttribution(reviewer, { status: 0 }),
  }, { missionStore: store, lifecycleService: new MissionLifecycleService(store) });
  assert.deepEqual(requested, { outcome: 'recorded' });
}

async function recordRepair(fixture: RepairFixture, store: SqliteMissionStore, mission: Mission,
  repair: { content: string; summary: string; finding: string; evidence: string }): Promise<void> {
  fs.writeFileSync(path.join(fixture.worktree, 'fix.txt'), repair.content);
  const resultingRevision = seedGit(fixture.worktree, [
    ['add', 'fix.txt'], ['commit', '-qm', repair.summary], ['rev-parse', 'HEAD'],
  ]);
  const proof = await new MissionCheckpointService(store).record({
    operationId: 'review-fixture-repair-proof', missionId: mission.id, capabilities: new Set(['checkpoint:record']),
    expectedVersion: missionVersion(await fixture.version()), checkpoint: { missionId: mission.id,
      name: 'CP-1', nextActionText: 'Independent review', goalCheck: [{ criterion: 'feature ships', evidence: 'fix.txt:1' }] },
  });
  assert.equal(proof.status, 'completed', proof.error?.message ?? 'record the repair checkpoint');
  const resolved = await recordImplementerResolution(fixture.slug, {
    itemDispositions: [{ kind: 'fixed', findingId: reviewFindingId(repair.finding) }],
    evidence: repair.evidence, resultingRevision,
    respondedAt: new Date().toISOString(), expectedVersion: Number(proof.value!.version),
  }, { missionStore: store });
  assert.deepEqual(resolved, { outcome: 'recorded' });
}

/** The durable starting state of a scenario; every entry starts from the same bytes. */
async function openState(scenario: ParityScenario, fixture: RepairFixture, store: SqliteMissionStore, original: Mission): Promise<void> {
  const save = async (mission: Mission) => { await store.save(mission, missionVersion(await fixture.version())); };
  const active = { ...original, status: 'active', rawStatus: 'active' } as Mission;
  if (scenario === "first-review preparation" || scenario === 'findings-request') {
    await save({ ...active, closedAt: null, review: null } as Mission);
  } else if (scenario === 'findings-resolution') {
    const round = original.review!.rounds.at(-1)!;
    await requestChangesThroughDecisionOwner(fixture, store, round.reviewer, String(round.subject.revision));
  } else if (scenario === 'interrupted-pending-review') {
    await save(active);
  } else if (scenario === 'already-approved') {
    await save({ ...original, status: 'review', rawStatus: 'review', closedAt: null } as Mission);
  } else if (scenario === 'human-intervention') {
    await save({ ...active, review: requestReviewIntervention(original.review!, { requestedAt: '2026-10-01T13:00:00Z', requestedBy: 'workflow', reason: 'REPAIR_EXHAUSTED' }) } as Mission);
  }
}

export async function parityCase(scenario: ParityScenario, entry: 'cli' | 'board', t: TestContext): Promise<ParityOutcome> {
  const findingsResolution = scenario === 'findings-resolution';
  const pending = findingsResolution || scenario === 'interrupted-pending-review' || scenario === 'human-intervention';
  const findingsRequest = scenario === 'findings-request';
  const slug = findingsResolution || findingsRequest ? 'px-2817' : 'task-entry-parity';
  // Start the multi-round case at the first pending review. The first-review
  // scenario separately checks preparation from Active through both entries.
  const fixture = await openRepairFixture({
    slug, configuredVerification: !findingsResolution,
    ...(findingsRequest ? { reviewActionLimit: 4 } : {}),
    state: pending ? 'undecided-review' : 'approved-integration', verificationPolicy: fixturePolicyBinding(),
    // POMDP runs the required check for the revision before a candidate may reach integration,
    // so every parity scenario pins a passing gate; the case stays about entry-point parity.
    gateCommand: 'true' });
  const priorConfinement = process.env.PARALLIX_NO_BUBBLEWRAP;
  process.env.PARALLIX_NO_BUBBLEWRAP = '1';
  const messages: string[] = [];
  const previousLogger = setLogger({ log: text => { messages.push(String(text)); }, error: text => { messages.push(String(text)); } });
  t.after(async () => {
    setLogger(previousLogger);
    setWorkflowLaunchPort(null); setCommandPathProbe(null); setLauncherHealthProbe(null);
    if (priorConfinement === undefined) { delete process.env.PARALLIX_NO_BUBBLEWRAP; } else { process.env.PARALLIX_NO_BUBBLEWRAP = priorConfinement; }
    await fixture.close();
  });
  const store = new SqliteMissionStore(fixture.database);
  await openState(scenario, fixture, store, await fixture.load());
  const launches: string[] = [];
  setCommandPathProbe(() => '/fixture-agent');
  setLauncherHealthProbe(() => ({ ok: true as const }));
  // The entry itself still uses the public CLI or board controller. Agent doubles
  // publish through the same decision owners without starting another CLI graph.
  const invoke = (args: string[]) => runCli(args, { operatorInvocation: false, baseCwd: fixture.worktree, log: text => { messages.push(text); return text; }, error: text => { messages.push(text); return text; } });
  setWorkflowLaunchPort(({ prompt, worktree }: { prompt: string; worktree?: string }) => ({
    invocation: { command: 'fixture-agent', args: [], options: { cwd: worktree } },
    resultPromise: (async () => {
      const mission = await fixture.load();
      const round = mission.review!.rounds.at(-1)!;
      if (/^Mode: review\./m.test(prompt)) {
        launches.push('review');
        const revision = String(round.reviewerPolicy?.revision ?? round.subject.revision);
        if (scenario === 'findings-request') {
          await requestChangesThroughDecisionOwner(fixture, store, round.reviewer, revision);
        } else {
          await approveThroughDecisionOwner(fixture, store, round.reviewer, revision);
        }
      } else {
        launches.push('implement');
        await recordRepair(fixture, store, mission, {
          content: 'fixed\n', summary: 'fix F1', finding: 'F1', evidence: 'fixed in fix.txt',
        });
      }
      return { status: 0, stdout: '', stderr: '' };
    })(),
  }));
  const approvalBefore = (await fixture.load()).review?.rounds[0].decision;
  const lanesBefore = (await fixture.laneEvents()).length;
  const code = await enterReviewVia(entry, fixture, store, messages, invoke);
  const outcome = { code, mission: await fixture.load(), launches, laneEvents: (await fixture.laneEvents()).slice(lanesBefore),
    messages: messages.join('\n'),
    gateRunStatus: readIntegrationGateResult(fixture.worktree)?.status ?? null };
  if (scenario === 'already-approved') {
    assert.deepEqual(outcome.mission.review!.rounds[0].decision, approvalBefore, 'restart preserves the original judgment and its provenance');
  }
  t.diagnostic(`${scenario}/${entry}: code=${code} status=${outcome.mission.status} rounds=${outcome.mission.review?.rounds.length} launches=${launches} lanes=${outcome.laneEvents.map(e => `${e.from_status}>${e.to_status}`)}\n${outcome.messages.slice(-1200)}`);
  return outcome;
}

/** Public CLI rehearsal with real Git, SQLite and shell gates; only the agent process is deterministic. */
export async function concurrentPolicyCase(t: TestContext, dualFailure = false): Promise<ConcurrentPolicyOutcome> {
  const artifact = fs.readFileSync(path.resolve('config/verification-policy/time-policy.json'), 'utf8');
  const gate = `mkdir -p .workflow; touch .workflow/tests-started; i=0; while test ! -f .workflow/agent-started; do i=$((i+1)); test "$i" -lt 500 || exit 9; sleep 0.01; done; ${dualFailure ? 'test -f fix.txt' : 'touch .workflow/tests-passed'}`;
  const fixture = await openRepairFixture({ slug: 'task-concurrent-policy', state: 'undecided-review', gateCommand: gate,
    verificationPolicy: { artifact: 'config/time-policy.json', content: artifact } });
  if (dualFailure) {
    const configPath = path.join(fixture.worktree, 'workflow.config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(configPath, JSON.stringify({ ...config, reviewActionLimit: 5 }, null, 2));
    fixture.git(fixture.worktree, ['add', 'workflow.config.json']);
    fixture.git(fixture.worktree, ['commit', '-m', 'configure review action boundary']);
  }
  const priorConfinement = process.env.PARALLIX_NO_BUBBLEWRAP;
  process.env.PARALLIX_NO_BUBBLEWRAP = '1';
  const messages: string[] = [];
  const previousLogger = setLogger({ log: text => { messages.push(String(text)); }, error: text => { messages.push(String(text)); } });
  t.after(async () => {
    setLogger(previousLogger); setWorkflowLaunchPort(null); setCommandPathProbe(null); setLauncherHealthProbe(null);
    if (priorConfinement === undefined) delete process.env.PARALLIX_NO_BUBBLEWRAP; else process.env.PARALLIX_NO_BUBBLEWRAP = priorConfinement;
    await fixture.close();
  });
  setCommandPathProbe(() => '/fixture-agent'); setLauncherHealthProbe(() => ({ ok: true as const }));
  const store = new SqliteMissionStore(fixture.database);
  const invoke = (args: string[]) => runCli(args, { operatorInvocation: false, baseCwd: fixture.worktree,
    log: text => { messages.push(text); return text; }, error: text => { messages.push(text); return text; } });
  let startsBeforeVerdict: string[] = [];
  let reviewerLaunches = 0;
  let jointRepairPrompt: string | null = null;
  const launches: string[] = [];
  setWorkflowLaunchPort(({ prompt, worktree }: { prompt: string; worktree?: string }) => ({
    invocation: { command: 'fixture-agent', args: [], options: { cwd: worktree } },
    resultPromise: (async () => {
      if (/^Mode: act-on-review\./m.test(prompt)) {
        launches.push('implement');
        jointRepairPrompt = prompt;
        await recordRepair(fixture, store, await fixture.load(), {
          content: 'fixed together\n', summary: 'fix joined verification findings', finding: 'A1',
          evidence: 'joint repair prompt carried the gate and agent findings',
        });
        return { status: 0, stdout: '', stderr: '' };
      }
      reviewerLaunches += 1;
      launches.push('review');
      assert.match(prompt, /^Mode: review\./m);
      for (let count = 0; count < 500 && !fs.existsSync(path.join(fixture.worktree, '.workflow', 'tests-started')); count++) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(fs.existsSync(path.join(fixture.worktree, '.workflow', 'tests-started')), true, 'integration tests started before agent verdict');
      fs.mkdirSync(path.join(fixture.worktree, '.workflow'), { recursive: true });
      fs.writeFileSync(path.join(fixture.worktree, '.workflow', 'agent-started'), 'started\n');
      for (let count = 0; count < 500; count++) {
        const rows = await fixture.database.query<{ event_data: string }>(
          'SELECT event_data FROM operational_history WHERE event_type = ? ORDER BY id', [REVIEW_START_DECISION_EVENT]);
        startsBeforeVerdict = rows.map(row => (JSON.parse(row.event_data) as { actualAction: string }).actualAction);
        if (['human', 'tests', 'agent'].every(action => startsBeforeVerdict.includes(action))) break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      const round = (await fixture.load()).review!.rounds.at(-1)!;
      const revision = String(round.reviewerPolicy?.revision ?? round.subject.revision);
      if (dualFailure && reviewerLaunches === 1) {
        await requestChangesThroughDecisionOwner(fixture, store, round.reviewer, revision, '## A1: agent finding', 'fixture red');
      } else {
        await approveThroughDecisionOwner(fixture, store, round.reviewer, revision);
      }
      return { status: 0, stdout: '', stderr: '' };
    })(),
  }));
  const lanesBefore = (await fixture.laneEvents()).length;
  const code = await enterReviewVia('cli', fixture, store, messages, invoke);
  const startsAfterFirstRun = await fixture.database.query<{ event_data: string }>(
    'SELECT event_data FROM operational_history WHERE event_type = ? ORDER BY id', [REVIEW_START_DECISION_EVENT]);
  const withdrawalsAfterFirstRun = await fixture.database.query(
    'SELECT event_data FROM operational_history WHERE event_type = ? ORDER BY id', [HUMAN_REVIEW_WITHDRAWAL_EVENT]);
  const launchCountAfterFirstRun = launches.length;
  const implementerLaunchesAfterFirstRun = launches.filter(launch => launch === 'implement').length;
  const restartCode = dualFailure ? null : await invoke(['review', fixture.slug]);
  const startsAfterRestart = await fixture.database.query<{ event_data: string }>(
    'SELECT event_data FROM operational_history WHERE event_type = ? ORDER BY id', [REVIEW_START_DECISION_EVENT]);
  const withdrawalRows = await fixture.database.query(
    'SELECT event_data FROM operational_history WHERE event_type = ? ORDER BY id', [HUMAN_REVIEW_WITHDRAWAL_EVENT]);
  if (dualFailure) {
    assert.equal(withdrawalsAfterFirstRun.length, 1, `the red round writes one withdrawal before restart\n${messages.slice(-16).join('\n')}`);
    assert.equal(withdrawalRows.length, 1, 'the red round records one withdrawal');
    assert.equal(implementerLaunchesAfterFirstRun, 1, `the dual failure launches one joint implementer\n${messages.slice(-20).join('\n')}`);
  } else {
    assert.deepEqual(startsAfterRestart.map(row => row.event_data), startsAfterFirstRun.map(row => row.event_data),
      'restart appends no human, tests, or agent request for the settled round key');
    assert.equal(launches.length, launchCountAfterFirstRun, 'restart launches no duplicate reviewer or joint implementer');
    assert.equal(reviewerLaunches, 1, `restart launches no duplicate reviewer\n${messages.slice(-16).join('\n')}`);
  }
  const outcome = { code, mission: await fixture.load(), launches, laneEvents: (await fixture.laneEvents()).slice(lanesBefore),
    messages: messages.join('\n'), gateRunStatus: readIntegrationGateRun(fixture.worktree, resolveConfiguration(process.env))?.status ?? null,
    startsBeforeVerdict, withdrawals: withdrawalRows.length, jointRepairPrompt };
  t.diagnostic(`concurrent policy: code=${code} starts=${startsBeforeVerdict.join(',')} gate=${outcome.gateRunStatus} withdrawals=${outcome.withdrawals} launches=${launches.join(',')}`);
  if (!dualFailure) {
    assert.equal(restartCode, 0, `restart preserves the settled result\n${outcome.messages.slice(-4000)}`);
  }
  return outcome;
}
