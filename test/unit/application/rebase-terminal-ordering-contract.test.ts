import { sharedConflictHarness, run } from '../../helpers/rebase-conflict-fixture.js';
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { configureRebaseObservation, rebaseObservation, type GitCommandResult, type RebaseWorkflowPort } from '../../../src/application/ports/rebase-workflow.js';
import { configureMissionWriteAuthorization } from '../../../src/application/ports/mission-write-authorization.js';
import type { OperationalHistoryEntry } from '../../../src/application/ports/operation-history.js';
import { installModuleMocks, mockModule } from '../../lib/module-mock.js';
import { resolveConfiguration } from '../../../src/composition/config.js';
import { repositoryId } from '../../../src/domain/repository.js';
import { missionId } from '../../../src/domain/mission.js';
import type { WorkflowOperation } from '../../../src/domain/workflow-operation.js';
import { SqliteOperationalHistoryRepository } from '../../../src/adapters/sqlite/operational-history-repository.js';
import { observedRebases } from '../../../src/application/projections/verification-observation-reader.js';

const sqlite = mockModule<typeof import('../../../src/adapters/sqlite/adapter-factory.js')>(
  '../../../src/adapters/sqlite/adapter-factory.js', import.meta.url);
const repository = mockModule<typeof import('../../../src/adapters/git/repository-identity.js')>(
  '../../../src/adapters/git/repository-identity.js', import.meta.url);
await installModuleMocks();
const { bindRebaseObservation } = await import('../../../src/composition/rebase-observation.js');

// Behavior-owned suite: the direct `px rebase` command's terminal contract — every started attempt records its
// terminal observation before the single terminating exit, and only a runner-observed cancellation replaces it.
// Attempt-scoped interruption evidence stays here (px-0068.03 F8-F10); conflict classification stays in
// test/unit/application/rebase-conflict-recovery-contract.test.ts.

describe('direct rebase terminals precede the terminating exit', () => {
  test('running, conflict and terminal direct rebase rows join the authorized operation (TASK-2898)', async t => {
    const operation: WorkflowOperation = { id: 'owned-rebase', repositoryId: repositoryId('repo'),
      missionId: missionId('task-2503'), generation: 2, phase: 'executing', requestKey: 'request',
      command: 'rebase:run', providerStarted: false, agent: null, reviewer: null, originalStatus: 'active',
      previousAssignee: null, owner: { pid: 1, identity: 'test' }, createdAt: '', updatedAt: '', reason: null };
    const history: OperationalHistoryEntry[] = [];
    t.mock.method(sqlite, 'initOperatorState', async () => ({ db: {} }));
    t.mock.method(SqliteOperationalHistoryRepository.prototype, 'append',
      async (entry: OperationalHistoryEntry) => { history.push(entry); });
    t.mock.method(repository, 'resolveCanonicalRepositoryId', () => operation.repositoryId);
    configureMissionWriteAuthorization({ operationId: operation.id, generation: operation.generation, assert: async () => {} });
    t.after(() => { configureMissionWriteAuthorization(null); configureRebaseObservation(null); });
    bindRebaseObservation(resolveConfiguration({}));
    const h = sharedConflictHarness({ ...rebaseObservation(), readReviewState: async () => ({ implementer: 'codex' }),
      startAgent: async () => ({ agent: 'codex', result: { status: 3 } }) });
    await run(h);
    assert.deepEqual(h.exitCodes, [3]);
    const joined = observedRebases({ repositoryId: operation.repositoryId, history, operations: [operation] }, new Set());
    assert.deepEqual(joined.map(row => row.outcome).sort(), ['conflict', 'failed', 'running']);
    assert.equal(new Set(joined.map(row => row.sourceId)).size, 1);
    for (const row of joined) {
      assert.equal(row.operationId, operation.id);
      assert.equal(row.generation, operation.generation);
      assert.equal(row.missionId, operation.missionId);
    }
  });

  async function terminate(overrides: Partial<RebaseWorkflowPort>, adapt = (base: RebaseWorkflowPort) => base) {
    const events: string[] = [], exit = (code: number): never => { events.push(`exit:${code}`); throw new Error('process exited'); };
    const h = sharedConflictHarness({ readReviewState: async () => ({ implementer: 'codex' }), newRebaseObservationId: () => 'source-1',
      observeRebase: async value => { await new Promise(setImmediate); events.push(`${value.id}:${value.attempt}:${value.outcome}`); }, exit, ...overrides });
    await assert.rejects(run({ ...h, port: adapt(h.port) }), /process exited|signal abort/);
    return events;
  }
  const failedResolver = { startAgent: async () => ({ agent: 'codex', result: { status: 3 } }) }, failedEvents = ['source-1:1:running', 'source-1:1:conflict', 'source-1:1:failed', 'exit:3'];
  const killedResolver = { startAgent: async () => ({ agent: 'codex', result: { status: null, signal: 'SIGTERM' } }) };
  const aborted = () => { throw Object.assign(new Error('signal abort'), { name: 'AbortError' }); };
  const onRebase = (result: () => GitCommandResult) => ({ git: (args: string[]) => args.includes('rebase') && args.includes('main') ? result() : { status: 0, stdout: '', stderr: '' } });
  const rebaseFailureEvents = ['source-1:1:running', 'source-1:1:failed', 'exit:1'];
  test('a failed shared-conflict resolver retains its same-source terminal before the existing status (px-0068.03)', async () => assert.deepEqual(await terminate(failedResolver), failedEvents));
  class Adapter { slug = 'task-2503'; inferSlug() { return this.slug; } }
  test('a frozen class-based port keeps its prototype methods and their receiver (px-0068.03)', async () => assert.deepEqual(
    await terminate(failedResolver, ({ inferSlug: _own, ...rest }) => Object.freeze(Object.assign(new Adapter(), rest))), failedEvents));
  test('a throwing terminal-time revision lookup still retains the failed terminal (px-0068.03)', async () => { let resolved = false; assert.deepEqual(await terminate({ startAgent: async () => { resolved = true; return { agent: 'codex', result: { status: 3 } }; } },
      base => ({ ...base, git: args => { if (resolved && args.includes('rev-parse')) { throw new Error('worktree vanished'); } return base.git(args); } })), failedEvents); });
  test('an unavailable history store keeps the command status (px-0068.03)', async () => assert.deepEqual(await terminate({ ...failedResolver, observeRebase: async value => { if (value.outcome === 'failed') { throw new Error('history unavailable'); } } }), ['exit:3']));
  test('a pre-claim blocker records no rebase attempt (px-0068.03)', async () => assert.deepEqual(await terminate({ detectRebaseState: () => ({ inProgress: false, otherOperation: 'merge', unmergedFiles: [] }) }), ['exit:1']));
  test('a cancelled Git wait, an aborted Git command and a runner-signalled rebase stay interruptions (px-0068.03)', async () => {
    for (const waitForRelease of [async () => ({ released: false, stopReason: 'cancelled' }), async () => aborted()]) {
      assert.deepEqual(await terminate({ gitContention: { inspect: () => ({ kind: 'lock-contention', family: 'index' }), waitForRelease } as unknown as RebaseWorkflowPort['gitContention'] }), ['source-1:1:running', 'exit:1']);
    }
    assert.deepEqual(await terminate(onRebase(aborted)), ['source-1:1:running']);
    for (const killed of [{ status: null, signal: 'SIGTERM' }, { status: null, signal: 'SIGINT' }]) { // only the runner's signal names a cancellation
      assert.deepEqual(await terminate(onRebase(() => ({ stdout: '', stderr: '', ...killed }))), ['source-1:1:running', 'exit:1'], JSON.stringify(killed));
    }
  });
  test('an ordinary numeric rebase exit keeps its failed terminal without signal evidence (px-0068.03 F8)', async () => {
    for (const ordinary of [{ status: 143 }, { status: 130 }, { status: 128 }]) { // a failed command, never an inferred signal
      assert.deepEqual(await terminate(onRebase(() => ({ stdout: '', stderr: '', ...ordinary }))), rebaseFailureEvents, JSON.stringify(ordinary));
    }
  });
  test('a resolver child killed while the command keeps running stays an interruption beside an ordinary resolver exit (px-0068.03 F9)', async () => {
    assert.deepEqual(await terminate(killedResolver), ['source-1:1:running', 'source-1:1:conflict', 'exit:1']);
    assert.deepEqual(await terminate(failedResolver), failedEvents);
  });
  test('resolver exhaustion retains cancellation evidence through the terminating exit (px-0068.03 F12)', async () => {
    assert.deepEqual(await terminate({
      startAgent: async () => {
        throw Object.assign(new Error('All eligible conflict resolvers blocked'), {
          kind: 'agent-pool-exhausted',
          failureReason: { version: 1, code: 'agent-quota', source: 'provider' },
          terminationSignal: 'SIGINT',
        });
      },
      selectAgent: () => null,
    }), ['source-1:1:running', 'source-1:1:conflict', 'exit:1']);
  });
  test('completion recovery keeps cancellation from the launch that exhausted its budget (px-0068.03 F12)', async () => {
    for (const throughPoolExhaustion of [false, true]) {
      let launches = 0;
      const events = await terminate({
        startAgent: async () => {
          if (++launches === 1) { return { agent: 'codex', result: { status: 0 } }; }
          if (throughPoolExhaustion) {
            throw Object.assign(new Error('No remaining repair agents'), { terminationSignal: 'SIGTERM' });
          }
          return { agent: 'codex', result: { status: null, signal: 'SIGTERM' } };
        },
        detectRebaseState: () => ({ inProgress: launches > 0, unmergedFiles: [] }),
      });
      assert.ok(launches > 1, 'the completion recovery launched a repair');
      assert.deepEqual(events, ['source-1:1:running', 'source-1:1:conflict', 'exit:1']);
    }
  });
  test('an ordinary continue failure after a signalled retry still settles (px-0068.03 F13)', async () => {
    const file = 'missions/task-2503/CP-1.md';
    let rebasing = false;
    let continues = 0;
    const events = await terminate({
      git: args => {
        const output = { stdout: '', stderr: '' };
        if (args.includes('--continue')) {
          return ++continues === 1
            ? { ...output, status: null, signal: 'SIGTERM' }
            : { ...output, status: 128 };
        }
        if (args.includes('rebase')) {
          rebasing = true;
          return { ...output, status: 1, failureReason: { version: 1, code: 'git-conflict', source: 'git' } };
        }
        return { ...output, status: 0, stdout: args.includes('--porcelain') ? `M  ${file}` : '' };
      },
      detectRebaseState: () => ({ inProgress: rebasing, unmergedFiles: rebasing && !continues ? [file] : [] }),
    });
    assert.equal(continues, 2);
    assert.deepEqual(events, ['source-1:1:running', 'source-1:1:conflict', 'source-1:1:failed', 'exit:1']);
  });
  test('a fresh attempt on an advanced base keeps its failed terminal after an interrupted attempt (px-0068.03 F10)', async () => {
    let continues = 0; let bases = 0; let conflicted = false;
    const result = (status: number, extra: Partial<GitCommandResult> = {}): GitCommandResult => ({ status, stdout: '', stderr: '', ...extra });
    const git = (args: string[]): GitCommandResult => {
      if (args.includes('--continue')) { continues++; conflicted = false; return result(1, { signal: 'SIGTERM' }); }
      if (args.includes('rebase')) {
        if (continues) { return result(128); }
        conflicted = true;
        return result(1, { failureReason: { version: 1, code: 'git-conflict', source: 'git' }, stderr: 'CONFLICT (content): Merge conflict in missions/task-2503/CP-1.md' });
      }
      if (args.includes('rev-parse')) { return result(0, { stdout: args.includes('HEAD') ? 'head-1' : `base-${++bases}` }); }
      if (args.includes('merge-base')) { return result(args[args.length - 1] === 'HEAD' ? 1 : 0); }
      return result(0);
    };
    assert.deepEqual(await terminate({ git,
      detectRebaseState: () => conflicted ? { inProgress: true, unmergedFiles: ['missions/task-2503/CP-1.md'] } : { inProgress: false, unmergedFiles: [] } }),
      ['source-1:1:running', 'source-1:1:conflict', 'source-1:2:running', 'source-1:2:failed', 'exit:1']);
  });
});
