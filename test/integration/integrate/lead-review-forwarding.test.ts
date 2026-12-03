// Lead delegates an undecided review; it never decides or integrates it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setCommandPathProbe, setLauncherHealthProbe, setWorkflowLaunchPort } from '../../../src/adapters/agents/agents.js';
import { WorkflowProcessAdapter } from '../../../src/adapters/process/workflow-process.js';
import { runWorkflowWorker } from '../../../src/composition/workflow-operations.js';
import { resolveConfiguration } from '../../../src/composition/config.js';
import { configureMissionWriteAuthorization } from '../../../src/application/ports/mission-write-authorization.js';
import { SqliteMissionStore } from '../../../src/adapters/sqlite/mission-store.js';
import { approveThroughDecisionOwner } from '../../fixtures/review-entry-parity.js';
import { run } from '../../../src/composition/create-cli.js';
import { openRepairFixture, fixturePolicyBinding } from '../../lib/integration-repair-fixture.js';

test('task-2620 AC1: px lead forwards an undecided review round to review and records no approval', async (t) => {
  // Check real Lead forwarding on a stored Mission without the legacy task mirror.
  const fixture = await openRepairFixture({ slug: 'px-9620', state: 'undecided-review',
    verificationPolicy: fixturePolicyBinding(), gateCommand: 'true' });
  // The fixture seeds a legacy owner for other repair entry tests. Lead must
  // start at the outer CLI boundary and obtain a fresh workflow claim.
  configureMissionWriteAuthorization(null);
  const workers: Promise<number>[] = [];
  t.after(async () => {
    await Promise.allSettled(workers);
    setWorkflowLaunchPort(null);
    setLauncherHealthProbe(null);
    setCommandPathProbe(null);
    await fixture.close();
  });
  const configuration = resolveConfiguration(process.env);
  t.mock.method(WorkflowProcessAdapter.prototype, 'launch', async (id: string) => {
    const work = runWorkflowWorker(id, fixture.worktree, configuration, true);
    workers.push(work);
    void work.catch(() => {});
  });
  const store = new SqliteMissionStore(fixture.database);
  const atReviewerLaunch: Array<{ approved: boolean; status: string }> = [];
  setCommandPathProbe(() => '/fixture-agent');
  setLauncherHealthProbe(() => ({ ok: true as const }));
  // The configured reviewer reached through `review` is the only
  // actor that decides. It records what lead left behind, then approves
  // through the same decision owner as the CLI's verdict command.
  setWorkflowLaunchPort(({ prompt, worktree }: { prompt: string; worktree?: string }) => ({
    invocation: { command: 'fixture-agent', args: [], options: { cwd: worktree } },
    resultPromise: (async () => {
      if (/^Mode: review\./m.test(prompt)) {
        const mission = await fixture.load();
        atReviewerLaunch.push({ approved: mission.review!.rounds.some((round) => round.decision?.kind === 'approved'), status: mission.status });
        const round = mission.review!.rounds.at(-1)!;
        await approveThroughDecisionOwner(fixture, store, round.reviewer, String(round.reviewerPolicy?.revision ?? round.subject.revision));
      }
      return { status: 0, stdout: '', stderr: '' };
    })(),
  }));

  // Lead settles the review it forwarded before it returns, so the fixture is
  // closed only after that review has finished.
  await run(['lead', '--once', '--budget', '0', fixture.slug], { baseCwd: fixture.worktree, log: () => '', error: () => '' });
  const mission = await fixture.load();

  assert.deepEqual(await Promise.all(workers), [0], 'one admitted operation completed');
  assert.deepEqual(atReviewerLaunch, [{ approved: false, status: 'review' }], 'lead forwarded to review once, with no approval written before the reviewer ran');
  const approvals = mission.review!.rounds.filter((round) => round.decision?.kind === 'approved');
  assert.equal(approvals.length, 1, 'the only approval is the one the forwarded reviewer recorded');
  assert.notEqual(mission.status, 'done', 'lead did not integrate');
});

