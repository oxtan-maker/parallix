import { stubIntegrateWorkflowPorts } from '../../helpers/stub-integrate-workflow-ports.js';
import { finalRevisionGitResult } from '../../helpers/integrate-git-doubles.js';
import { fixtureMission as completeMissionFixture } from '../../fixtures/mission-builders.js';
import { integrationContext } from '../../fixtures/integration-context.js';
import { missionExecutionContext } from '../../fixtures/mission-execution-context.js';
// Historical regression provenance: TASK-2500.
// Covers the recorded-brief contract, Mission integration service, and
// configuration admission through the integration command.
import test, { mock, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mockModule, installModuleMocks } from '../../lib/module-mock.js';
import { mkdtemp as registeredMkdtemp } from '../../helpers/temp-dir.js';
import type { IntegrateWorkflowPorts } from '../../../src/application/ports/integrate-workflow.js';
import type { MissionStore, MissionTransitionStore } from '../../../src/application/domain-ports.js';
import type { LaneTransitionEvent } from '../../../src/domain/board-event.js';
import type { Mission } from '../../../src/domain/mission.js';
import type { MissionStatus } from '../../../src/domain/mission.js';
import { approvedReview, inMemoryTransitionStore, integrateCommandMission } from '../../fixtures/mission-builders.js';

// Declaration order is load-bearing: installModuleMocks relinks modules in this order, so a
// module must be declared after the modules it depends on (merged from every section below).
mockModule('../../../src/adapters/git/git.js', import.meta.url);
mockModule('../../../src/adapters/filesystem/mission-utils.js', import.meta.url);
mockModule('../../../src/adapters/backlog/backlog.js', import.meta.url);
mockModule('../../../src/adapters/forgejo/forgejo.js', import.meta.url);
mockModule('../../../src/adapters/verification/verification.js', import.meta.url);
mockModule('../../../src/adapters/cli/commands/integrate.js', import.meta.url);
mockModule('../../../src/adapters/git/mission-execution-context.js', import.meta.url);
await installModuleMocks();
const { createIntegrationPreflight } = await import('../../../src/application/integrate/preflight.js');
const { createIntegrationContextBuilder } = await import('../../../src/application/integrate/context.js');
const { MissionIntegrationService } = await import('../../../src/application/mission-integration-service.js');
const { missionVersion, MissionStaleVersion } = await import('../../../src/application/domain-ports.js');
const { agentFamily } = await import('../../../src/domain/agents.js');
const { missionId, missionLabels } = await import('../../../src/domain/mission.js');
const { repositoryId } = await import('../../../src/domain/repository.js');
const { MissionLifecycleService } = await import('../../../src/application/mission-lifecycle-service.js');

// ---- integration recorded contract (consolidated from test/integration-recorded-contract.test.ts, TASK-2622.09) ----
describe("integration recorded contract", () => {
  function fixture() {
    let searches = 0;
    const ports = stubIntegrateWorkflowPorts({
      missionPaths: {
        findMissionDir: () => null,
        resolveWorktree: () => '/mission',
        missionBranchName: () => 'mission/task-2543',
        missionDirForSlug: () => '/base/missions/task-2543',
        findMissionDocInBranches: () => { searches++; return []; },
        conventionalWorktreePath: () => process.cwd(),
      },
      backlog: {
        resolveTaskFile: () => ({ ok: true as const, taskFile: '/mission/backlog/tasks/task-2543.md' }),
        getTaskAssignee: () => 'codex',
        getTaskClassification: () => 'ai_sdlc',
      },
      productConfig: { isForgejoReviewEnabled: () => false },
      git: {
        getCurrentBranch: () => 'mission/task-2543',
        git: (args: string[]) => ({ signal: null,  status: 0, stdout: args.includes('branch') ? 'main' : '', stderr: '' }),
        detectRebaseState: () => ({ inProgress: false, unmergedFiles: [] }),
      },
      checkout: { getUnresolvedIndexConflicts: () => ({ ok: true as const, files: [] }) },
      fileSystem: { existsSync: () => false },
      forgejo: {}, review: { readReviewState: async () => null }, landing: { createAbort: reason => new Error(reason) },
      stateMap: { toVirtual: () => 'ready-for-integration' },
    });
    return { ports, searches: () => searches };
  }

  test('receiving checkout blocks before stashing an unstaged payload path (PX-0095.11)', async () => {
    const slug = 'task-2543';
    const executionContext = missionExecutionContext({ missionId: slug, baseBranch: 'main', baseWorktree: '/base', missionWorktree: '/mission' });
    const { ports } = fixture();
    for (const file of ['docs/config.md', 'docs/operator notes ø.md ']) {
      const context = await createIntegrationContextBuilder(ports).buildIntegrationContext(slug, {
        executionContext,
        gitFn: args => ({
          signal: null, status: 0, stderr: '',
          stdout: args.includes('branch') ? 'main\n' : ` M ${file}${args.includes('-z') ? '\0' : '\n'}`,
        }),
      });
      assert.deepEqual(context.mainDirtyEntries, [` M ${file}`]);
      const result = createIntegrationPreflight(ports).printIntegrationPreflight(integrationContext({
        ...context, missionStatus: 'integration',
        missionBrief: { goal: 'repair', why: 'unblock integration', scope: null, outOfScope: [] },
      }), {
        gitFn: args => ({ signal: null, status: 0, stderr: '', stdout: args.includes('diff') ? `${file}\0` : '' }),
        log: () => {},
      });
      assert.deepEqual(result.failures, ['main-dirty-overlap']);
      assert.equal(result.warnings.includes('main-dirty'), false);
    }
  });

  test('unreadable receiving checkout status blocks integration (PX-0095.11)', async () => {
    const slug = 'task-2543';
    const { ports } = fixture();
    await assert.rejects(createIntegrationContextBuilder(ports).buildIntegrationContext(slug, {
      executionContext: missionExecutionContext({ missionId: slug, baseBranch: 'main', baseWorktree: '/base', missionWorktree: '/mission' }),
      gitFn: args => args.includes('branch')
        ? { signal: null, status: 0, stdout: 'main', stderr: '' }
        : { signal: null, status: 128, stdout: '', stderr: 'fatal: cannot read the index' },
    }), /Could not inspect uncommitted changes in \/base \(fatal: cannot read the index\)/);
  });

  for (const recorded of [true, false]) {
    test(`integration ${recorded ? 'accepts a recorded brief without files' : 'explains how to recover a missing historical contract'}`, async () => {
      const { ports, searches } = fixture();
      const context = await createIntegrationContextBuilder(ports).buildIntegrationContext('task-2543', {
        executionContext: missionExecutionContext({ missionId: 'task-2543', baseBranch: 'main', baseWorktree: '/base', missionWorktree: '/mission' }),
      });
      assert.equal(context.area, 'all', 'missing mission files must not narrow verification to docs');
      const lines: string[] = [];
      const result = createIntegrationPreflight(ports).printIntegrationPreflight(integrationContext({
        ...context, missionStatus: 'integration',
        missionBrief: recorded ? { goal: 'repair', why: 'unblock integration', scope: null, outOfScope: [] } : null,
      }), { log: line => lines.push(line) });
      assert.deepEqual(result.failures, recorded ? [] : ['mission-doc']);
      assert.equal(searches(), recorded ? 0 : 1);
      if (!recorded) {
        assert.match(lines.join('\n'), /Mission doc: missions\/task-2543\/MISSION.md not found/);
        assert.match(lines.join('\n'), /px status task-2543 --json/);
        assert.match(lines.join('\n'), /px import-legacy --existing-only/);
        assert.match(lines.join('\n'), /px goal set/);
      }
    });
  }
});

// ---- Mission integration service (consolidated from test/mission-integration-service.test.ts, TASK-2622.09) ----
describe("Mission integration service", () => {
  const ID = missionId('task-2322-06-fixture');
  const mission: Mission = completeMissionFixture(String(ID), {
    id: ID, repositoryId: repositoryId('parallix'), title: 'fixture', labels: missionLabels([]),
    assignee: agentFamily('codex'), checkpoints: [], review: null, netEngineeringLines: null,
    status: 'integration', closedAt: null,
  });
  const capabilities = new Set(['integration:decide', 'closure:record'] as const);

  /**
   * Integration and closure both commit through `saveWithTransition`
   * (TASK-2347.02), so the fake routes it to whichever `save` a test supplied and
   * collects the lane events the service emitted.
   */
  function store(
    overrides: Partial<MissionTransitionStore> = {},
    events: LaneTransitionEvent[] = [],
  ): MissionTransitionStore {
    const base: MissionStore = {
      load: async () => ({ kind: 'found', mission, version: missionVersion(3) } as const),
      save: async () => missionVersion(4),
      ...overrides,
    };
    return {
      ...base,
      saveWithTransition: overrides.saveWithTransition
        ?? (async (next, expectedVersion, event) => {
          events.push(event);
          return base.save(next, expectedVersion);
        }),
    };
  }
  const fresh = <T>(value: T) => ({ source: 'git' as const, status: 'fresh' as const, value });

  describe('MissionIntegrationService', () => {
    it('accepts explicit fresh merge and verification facts before integration persistence', async () => {
      let saved: { value: Mission | null } = { value: null };
      const events: LaneTransitionEvent[] = [];
      const outcome = await new MissionIntegrationService(store({ save: async (next) => { saved.value = next; return missionVersion(4); } }, events)).decideIntegration({
        operationId: 'integrate', missionId: ID, capabilities, expectedVersion: missionVersion(3),
        occurredAt: '2026-07-30T06:00:00Z',
        facts: { git: fresh({ merged: true }), verification: fresh({ passed: true }) },
      });
      assert.equal(outcome.status, 'completed');
      assert.equal(saved.value!.status, 'done');
      // The lane event commits with the aggregate: throughput is derived from it.
      assert.deepEqual(events.map((event) => ({ from: event.from, to: event.to, trigger: event.trigger, key: event.idempotencyKey })), [
        { from: 'integration', to: 'done', trigger: 'integrate', key: `${ID}:integrate:2026-07-30T06:00:00Z` },
      ]);
    });

    it('rejects an absent observed verification fact before loading the Mission', async () => {
      let loaded = false;
      const outcome = await new MissionIntegrationService(store({ load: async () => { loaded = true; return { kind: 'found' as const, mission, version: missionVersion(3) }; } })).decideIntegration({
        operationId: 'integrate', missionId: ID, capabilities,
        facts: { git: fresh({ merged: true }), verification: { source: 'git', status: 'unavailable' } },
      });
      assert.equal(outcome.error!.kind, 'validation');
      assert.equal(loaded, false);
    });

    it('returns a conflict when persistence rejects the observed Mission version', async () => {
      const outcome = await new MissionIntegrationService(store({ save: async () => { throw new MissionStaleVersion(ID, missionVersion(3), missionVersion(4)); } })).decideIntegration({
        operationId: 'integrate', missionId: ID, capabilities,
        facts: { git: fresh({ merged: true }), verification: fresh({ passed: true }) },
      });
      assert.equal(outcome.error!.kind, 'conflict');
    });

    it('rejects integration from a Mission outside the integration lane', async () => {
      const outcome = await new MissionIntegrationService(store({
        load: async () => ({ kind: 'found' as const, mission: { ...mission, status: 'active', closedAt: null }, version: missionVersion(3) }),
      })).decideIntegration({
        operationId: 'integrate', missionId: ID, capabilities,
        facts: { git: fresh({ merged: true }), verification: fresh({ passed: true }) },
      });
      assert.equal(outcome.error!.kind, 'validation');
      assert.match(outcome.error!.message, /Cannot integrate while/);
    });

    it('reconciles a proven landed payload from a stranded review lane (TASK-2833)', async () => {
      let saved: Mission | null = null;
      const events: LaneTransitionEvent[] = [];
      const reviewMission = { ...mission, status: 'review' as const, closedAt: null };
      const outcome = await new MissionIntegrationService(store({
        load: async () => ({ kind: 'found' as const, mission: reviewMission, version: missionVersion(3) }),
        save: async next => { saved = next; return missionVersion(4); },
      }, events)).decideIntegration({
        operationId: 'recover-landed', missionId: ID, capabilities,
        occurredAt: '2026-07-30T06:00:00Z', landedRecovery: true,
        facts: { git: fresh({ merged: true }), verification: fresh({ passed: true }) },
      });

      assert.equal(outcome.status, 'completed');
      assert.equal(saved!.status, 'done');
      assert.deepEqual(events.map(event => ({ from: event.from, to: event.to, trigger: event.trigger })), [
        { from: 'review', to: 'done', trigger: 'integrate' },
      ]);
    });

    it('reports a non-stale persistence failure after a valid integration decision', async () => {
      const outcome = await new MissionIntegrationService(store({
        save: async () => { throw new Error('disk unavailable'); },
      })).decideIntegration({
        operationId: 'integrate', missionId: ID, capabilities,
        facts: { git: fresh({ merged: true }), verification: fresh({ passed: true }) },
      });
      assert.equal(outcome.error!.kind, 'execution');
      assert.match(outcome.error!.message, /disk unavailable/);
    });

    it('records closure only from a fresh completed integration observation', async () => {
      const done = { ...mission, status: 'done' as const, closedAt: null };
      const events: LaneTransitionEvent[] = [];
      const outcome = await new MissionIntegrationService(store({ load: async () => ({ kind: 'found' as const, mission: done, version: missionVersion(3) }) }, events)).close({
        operationId: 'close', missionId: ID, capabilities, closedAt: '2026-07-30T07:00:00Z',
        integration: fresh({ completed: true }),
      });
      assert.equal(outcome.status, 'completed');
      // close() routes through closeMission, which canonicalizes the closure
      // instant to UTC ISO-8601 with millisecond precision (TASK-2688).
      assert.equal(outcome.value!.mission.closedAt, '2026-07-30T07:00:00.000Z');
      assert.deepEqual(events, [], 'closing a done Mission must not emit a done-to-done lane event');
    });
  });
});

describe("integration mode admission", () => {
  const git = mockModule<typeof import('../../../src/adapters/git/git.js')>('../../../src/adapters/git/git.js', import.meta.url);
  const missionUtils = mockModule<typeof import('../../../src/adapters/filesystem/mission-utils.js')>('../../../src/adapters/filesystem/mission-utils.js', import.meta.url);
  const backlog = mockModule<typeof import('../../../src/adapters/backlog/backlog.js')>('../../../src/adapters/backlog/backlog.js', import.meta.url);
  const forgejo = mockModule<typeof import('../../../src/adapters/forgejo/forgejo.js')>('../../../src/adapters/forgejo/forgejo.js', import.meta.url);
  const verification = mockModule<typeof import('../../../src/adapters/verification/verification.js')>('../../../src/adapters/verification/verification.js', import.meta.url);
  const integrate = mockModule<typeof import('../../../src/adapters/cli/commands/integrate.js')>('../../../src/adapters/cli/commands/integrate.js', import.meta.url);
  const executionContext = mockModule<typeof import('../../../src/adapters/git/mission-execution-context.js')>('../../../src/adapters/git/mission-execution-context.js', import.meta.url);

  const SLUG = 'task-2500-mode';
  const LANDED_SHA = 'a11ced0000000000000000000000000000000001';

  function createFakeStore(status: MissionStatus) {
    return inMemoryTransitionStore(
      integrateCommandMission(SLUG, status, status === 'review' ? approvedReview(SLUG) : null),
      { persist: false, version: 7 },
    );
  }

  function servicesFor() {
    const store = createFakeStore('integration');
    return {
      store,
      lifecycle: new MissionLifecycleService(store),
      integration: new MissionIntegrationService(store),
      nel: { recordNel: async () => ({ }) },
    };
  }

  const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });

  interface RunResult {
    exitCode: number | undefined;
    reason: string | null | undefined;
    closeCalls: number;
    gitCalls: string[][];
  }

  async function runIntegrate(mode: string): Promise<RunResult> {
    const root = registeredMkdtemp('parallix-2500-mode-');
    fs.mkdirSync(path.join(root, 'backlog', 'tasks'), { recursive: true });
    // Exercise each setting through the same admission path.
    fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({
      adapters: { verification: { command: 'true' } },
      integration: { mode },
    }));
    const taskFile = path.join(root, 'backlog', 'tasks', 'task.md');
    fs.writeFileSync(taskFile, 'status: approved\n');
    const services = servicesFor();
    let closeCalls = 0;
    const close = services.integration.close.bind(services.integration);
    mock.method(services.integration, 'close', (...args: Parameters<typeof close>) => { closeCalls++; return close(...args); });
    const gitCalls: string[][] = [];

    // fmt.log writes through the default logger (console.log/console.error).
    mock.method(console, 'log', () => {});
    mock.method(console, 'error', () => {});
    mock.method(missionUtils, 'inferSlug', () => SLUG);
    mock.method(missionUtils, 'getPrimaryBranch', () => 'main');
    mock.method(missionUtils, 'getPrimaryWorktree', () => root);
    mock.method(missionUtils, 'findMissionDir', () => path.join(root, 'missions', SLUG));
    mock.method(missionUtils, 'findMissionArea', () => 'all');
    mock.method(missionUtils, 'conventionalWorktreePath', () => path.join(root, '..', SLUG));
    mock.method(missionUtils, 'resolveMainRepo', () => root);
    mock.method(missionUtils, 'missionTitle', () => 'fixture');
    mock.method(missionUtils, 'updateGraphifyKnowledgeGraph', () => false);
    mock.method(missionUtils, 'softResetTrailingBacklogNoise', () => false);
    mock.method(git, 'getCurrentBranch', () => `mission/${SLUG}`);
    mock.method(git, 'git', (args: string[]) => {
      gitCalls.push(args);
      const joined = args.join(' ');
      if (joined.includes('branch --show-current')) { return ok('main\n'); }
      if (joined.includes('log --format=%x00%H%x00%B')) { return ok('\0other0\0unrelated subject\n'); }
      if (args.includes('--format=%H%n%T')) { return finalRevisionGitResult(LANDED_SHA); }
      if (args.includes('show')) { return ok(`${LANDED_SHA}\n`); }
      if (joined.includes('merge') && joined.includes('--no-commit')) { return ok(''); }
      if (joined.includes('merge') && joined.includes('--abort')) { return ok(''); }
      if (joined.includes('merge') && joined.includes('--squash')) { return ok(''); }
      if (args.includes('diff') && args.includes('--cached')) { return ok('fixture.ts\n'); }
      if (args.includes('commit')) { return ok(''); }
      if (args.includes('merge-base')) { return ok(`${LANDED_SHA}\n`); }
      if (args.includes('rev-parse')) { return ok(`${LANDED_SHA}\n`); }
      return ok('');
    });
    mock.method(backlog, 'resolveTaskFile', () => ({ ok: true as const, taskFile }));
    mock.method(backlog, 'getTaskClassification', () => 'ai_sdlc');
    mock.method(backlog, 'getTaskStatus', () => 'approved');
    mock.method(backlog, 'getTaskAssignee', () => 'codex');
    mock.method(backlog, 'completeTask', () => true);
    mock.method(backlog, 'setTaskStatus', () => true);
    mock.method(forgejo, 'getPrStatus', () => ({ exists: true as const, state: 'open', merged: false, number: 1 }));
    mock.method(verification, 'captureVerifiedTreeProof', () => ({ ok: true as const, proof: { rootDir: root } }));
    mock.method(verification, 'assertVerifiedTreeProof', () => ({ ok: true as const }));
    // The fixture root is a stand-in repository, not a registered git worktree, so
    // the resolver is doubled: this root is both the Mission checkout and the receiving base.
    mock.method(executionContext, 'resolveMissionExecutionContext', (id: string) => ({
      ok: true as const,
      context: missionExecutionContext({ missionId: id, missionWorktree: root, baseWorktree: root, baseBranch: 'main' }),
    }));
    mock.method(process, 'cwd', () => root);
    let exitCode: number | undefined;
    let reason: string | null | undefined;
    try {
      await integrate.default([SLUG], {
        missionServicesFn: async () => services,
        exitFn: (code, diagnostic) => { exitCode = code; reason = diagnostic; },
      });
    } finally {
      mock.reset();
      fs.rmSync(root, { recursive: true, force: true });
    }
    return { exitCode, reason, closeCalls, gitCalls };
  }

  test('local integration reaches the squash merge', async () => {
    const result = await runIntegrate('local');
    assert.ok(result.gitCalls.some(args => args.includes('merge') && args.includes('--squash')));
  });

  test('integrate refuses former external modes before landing or publication (PX-0095.11)', async () => {
    for (const mode of ['github-pr', 'github-publish']) {
      const result = await runIntegrate(mode);
      assert.equal(result.exitCode, 1);
      assert.ok(result.reason?.includes(`integration.mode "${mode}" is not a supported integration mode`));
      assert.equal(result.closeCalls, 0);
      assert.ok(result.gitCalls.every(args => !['rebase', 'merge', 'push', 'commit'].some(operation => args.includes(operation))));
    }
  });
});
