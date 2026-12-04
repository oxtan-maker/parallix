import { fixtureMission, requestedChangesReview, inMemoryTransitionStore } from '../../../fixtures/mission-builders.js';
import { missionVersion, type MissionStore } from '../../../../src/application/domain-ports.js';
import { changeRevision } from '../../../../src/domain/review.js';
import { agentFamily } from '../../../../src/domain/agents.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { runReviewLoop } from '../../../../src/application/review-loop/review-loop.js';
import { fakeReviewLoopPorts } from '../../../helpers/review-loop-ports.js';

function storedResolution(resolved: boolean, overrides: { number?: number; implementer?: string; resultingRevision?: string } = {}) {
  const review = requestedChangesReview('task-2623', { startedAt: '2026-08-04T10:00:00Z', decidedAt: '2026-08-04T10:10:00Z' });
  return fixtureMission('task-2623', { assignee: agentFamily('claude'),
    review: { ...review, rounds: [{ ...review.rounds[0],
      number: overrides.number ?? 1, reviewer: agentFamily('codex'), implementer: agentFamily(overrides.implementer ?? 'claude'),
      phase: resolved ? 'pending-approval' : 'fixing',
      disposition: resolved ? 'CHANGES_MADE' : null,
      response: resolved ? { kind: 'resolved', respondedAt: '2026-08-04T10:30:00Z', resolutions: [], resultingRevision: changeRevision(overrides.resultingRevision ?? 'committed-fix') } : null,
    }] },
  });
}

function missingOutput(events: string[], options: { missionStore?: MissionStore; head?: () => string; onLaunch?: (_role: string) => void | Promise<void> } = {}) {
  let headReads = 0;
  const fake = fakeReviewLoopPorts({
    slug: 'task-2623',
    routing: { eligibleFamilies: () => ['codex'] },
    reviewPreparation: { reviewPreparation: async () => ({ ok: true as const }) },
    missionStore: (options.missionStore ?? null),
    provider: {
      pollReview: async () => 'REQUEST_CHANGES',
      pollDisposition: async () => { events.push('provider-poll'); return 'CHANGES_MADE'; },
    },
    artifacts: {
      consumeReviewer: async () => ({ consumed: true, ok: true as const, reviewState: 'REQUEST_CHANGES', reviewFindings: [{ id: 'F1', summary: 'preserve committed fix' }] }),
      consumeImplementer: async () => ({ consumed: false }),
    },
    agents: { launch: async launch => {
      events.push(`launch:${launch.role}`);
      await options.onLaunch?.(launch.role);
      return { agent: launch.agent, result: { status: 0 } };
    } },
    preReview: { head: options.head ?? (() => (++headReads === 1 ? 'before-fix' : 'committed-fix')) },
    output: { log: message => { events.push(`log:${message}`); }, error: message => { events.push(`error:${message}`); }, onAutonomousStop: reason => { events.push(`stop:${reason}`); } },
  });
  if (!options.missionStore) { return fake; }
  const actions = fake.ports.policyActions!;
  // This suite ends when the repair hands back the committed revision.
  return { ...fake, ports: { ...fake.ports, policyActions: { ...actions,
    select: (facts: Parameters<typeof actions.select>[0]) => facts.revision === 'committed-fix'
      ? Promise.resolve({ action: 'human' as const, failure: null }) : actions.select(facts),
  } } };
}

const request = { slug: 'task-2623', implementer: 'claude', reviewer: 'codex', actionLimit: 40 };

test('task-2623: exited implementer with no protocol output recovers before provider disposition polling', async () => {
  const events: string[] = [];
  await runReviewLoop(request, missingOutput(events).ports);

  const recovery = events.findIndex(event => /missing protocol output|artifact recovery|relaunching implementer/i.test(event));
  const providerPoll = events.indexOf('provider-poll');
  assert.ok(events.some(event => /completed act-on-review/.test(event)), `process completion is reported: ${events.join(' | ')}`);
  assert.ok(recovery >= 0, `exited implementer is reconciled immediately: ${events.join(' | ')}`);
  assert.ok(providerPoll < 0 || recovery < providerPoll, `recovery starts before provider polling: ${events.join(' | ')}`);
  assert.ok(events.some(event => /IMPLEMENTER_ARTIFACT_RETRY_EXHAUSTED/.test(event)), `missing output escalates without fabricating a disposition: ${events.join(' | ')}`);
});

test('task-2623: exited implementer with no committed revision still recovers before polling', async () => {
  const events: string[] = [];
  await runReviewLoop(request, missingOutput(events, { head: () => 'unchanged-revision' }).ports);
  assert.ok(!events.includes('provider-poll'), `exited implementer does not consume the provider timeout: ${events.join(' | ')}`);
  assert.ok(events.some(event => /missing protocol output/.test(event)), `silent exit starts recovery: ${events.join(' | ')}`);
});

test('task-2623: recovery accepts a matching stored resolution written by the relaunch', async () => {
  const events: string[] = [];
  let actOnReviewLaunches = 0;
  let resolved = false;
  const missionStore: MissionStore = {
    async load() { return { kind: 'found', mission: storedResolution(resolved), version: missionVersion(1) }; },
    async save(): Promise<never> { throw new Error('Unexpected resolution fixture save'); },
  };
  const fake = missingOutput(events, { missionStore, head: () => resolved ? 'committed-fix' : 'before-fix',
    onLaunch: role => { if (role === 'implementer') { resolved = ++actOnReviewLaunches >= 2; } } });
  await runReviewLoop(request, fake.ports);
  assert.ok(events.some(event => /recovery recognized stored workflow resolution/.test(event)), `relaunch resolution is accepted: ${events.join(' | ')}`);
  assert.ok(!events.some(event => /IMPLEMENTER_ARTIFACT_RETRY_EXHAUSTED/.test(event)), `matching authority prevents false escalation: ${events.join(' | ')}`);
  assert.ok(!events.includes('provider-poll'), `stored recovery resolution avoids polling: ${events.join(' | ')}`);
});

test('task-2623: a stored resolution is consumed only for the exiting implementer, round, and committed revision', async () => {
  const runWithCompletion = async (events: string[], overrides?: Parameters<typeof storedResolution>[1]) => {
    const missionStore = inMemoryTransitionStore(storedResolution(false));
    let head = 'before-fix';
    const fake = missingOutput(events, { missionStore, head: () => head, onLaunch: async role => {
      if (role === 'implementer') {
        const { version } = await missionStore.load();
        await missionStore.save(storedResolution(true, overrides), version);
        head = 'committed-fix';
      }
    } });
    await runReviewLoop(request, fake.ports);
  };
  const events: string[] = [];
  await runWithCompletion(events);
  assert.ok(events.some(event => /recognized stored workflow resolution/.test(event)), `matching resolution is recognized: ${events.join(' | ')}`);
  assert.ok(!events.includes('provider-poll'), `matching workflow resolution avoids provider polling: ${events.join(' | ')}`);

  const mismatches = [
    { number: 1, implementer: 'other-agent', resultingRevision: 'committed-fix' },
    { number: 2, implementer: 'claude', resultingRevision: 'committed-fix' },
    { number: 1, implementer: 'claude', resultingRevision: 'different-revision' },
  ];
  for (const mismatch of mismatches) {
    const rejected: string[] = [];
    await runWithCompletion(rejected, mismatch);
    assert.ok(!rejected.some(event => /recognized stored workflow resolution/.test(event)), `mismatch is not accepted: ${JSON.stringify(mismatch)}`);
    assert.ok(rejected.some(event => /superseded/.test(event)), `a different response cannot supersede the selected turn: ${JSON.stringify(mismatch)}`);
    assert.ok(!rejected.includes('provider-poll'));
  }
});
