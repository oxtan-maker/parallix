import { fixtureMission } from '../../../fixtures/mission-builders.js';
import { missionVersion } from '../../../../src/application/domain-ports.js';
import { startReview, applyReviewerCommand, ConfiguredReviewerEligibility, changeRevision, reviewFindingId } from '../../../../src/domain/review.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

import { ConcreteReviewReadAdapter } from '../../../../src/adapters/backlog/concrete-review-read-adapter.js';
import { ConcreteAgentReadAdapter } from '../../../../src/adapters/backlog/concrete-agent-read-adapter.js';
import { readAgentConfig } from '../../../../src/adapters/agents/agent-config.js';
import { BOARD_OPERATION_LOG_LIMIT, ConcreteOperationLogReadAdapter } from '../../../../src/adapters/backlog/concrete-operation-log-read-adapter.js';
import { ConcreteGitReadAdapter } from '../../../../src/adapters/backlog/concrete-git-read-adapter.js';
import { SqliteDatabaseAdapter } from '../../../../src/adapters/sqlite/database-adapter.js';
import { SqliteOperationalHistoryRepository } from '../../../../src/adapters/sqlite/operational-history-repository.js';
import { agentFamily } from '../../../../src/domain/agents.js';
import { missionId } from '../../../../src/domain/mission.js';
import { repositoryId } from '../../../../src/domain/repository.js';
import type { AgentBlocklistRepository } from '../../../../src/application/ports/agent-blocklist.js';
import type { OperationalHistoryRepository } from '../../../../src/application/ports/operation-history.js';
import { mkdtemp as registeredMkdtemp } from '../../../helpers/temp-dir.js';
import type { AgentBlockRoute } from '../../../../src/domain/agents.js';
import type { AgentBlockEntry } from '../../../../src/application/ports/agent-blocklist.js';

// ---------------------------------------------------------------------------
// Mock repositories
// ---------------------------------------------------------------------------

class MockBlocklistRepo implements AgentBlocklistRepository {
  private entries: AgentBlockEntry[] = [];

  async findAll(): Promise<readonly AgentBlockEntry[]> { return this.entries; }
  async findByAgent(agent: string, route?: AgentBlockRoute) { return this.entries.find(e => this.matches(e, agent, route)); }
  async save(entry: AgentBlockEntry) {
    const idx = this.entries.findIndex(e => this.matches(e, entry.agent, entry.route));
    if (idx >= 0) this.entries[idx] = entry; else this.entries.push(entry);
  }
  async deleteByAgent(agent: string, route?: AgentBlockRoute) { this.entries = this.entries.filter(e => !this.matches(e, agent, route)); }
  async clear() { this.entries = []; }

  private matches(entry: AgentBlockEntry, agent: string, route?: AgentBlockRoute) {
    return entry.agent === agent && entry.route?.model === route?.model && entry.route?.provider === route?.provider;
  }
}

class MockHistoryRepo implements OperationalHistoryRepository {
  private entries: Array<{ id?: number; eventType: string; eventData: string; createdAt: string }> = [];

  async findAll() { return this.entries as ReadonlyArray<{ id?: number; eventType: string; eventData: string; createdAt: string }>; }
  async findByType(type: string) { return this.entries.filter(e => e.eventType === type); }
  async append(entry: { eventType: string; eventData: string; createdAt: string }) {
    this.entries.push({ id: this.entries.length + 1, ...entry });
  }
  async clear() { this.entries = []; }
}

// ---------------------------------------------------------------------------
// ReviewReadAdapter tests
// ---------------------------------------------------------------------------

function reviewStore(phase: 'reviewing' | 'fixing' | 'approved' = 'reviewing') {
  const reviewer = agentFamily('codex');
  let review = startReview({ change: { kind: 'local-branch', sourceBranch: 'mission/task-1001', targetBranch: 'main' }, revision: changeRevision('head') },
    reviewer, agentFamily('custom'), '2026-07-20T10:00:00Z', ConfiguredReviewerEligibility.fromReviewStep({ eligible: [reviewer], strategy: 'random' }));
  if (phase === 'approved') { review = applyReviewerCommand(review, { type: 'approve', decidedAt: '2026-07-20T11:00:00Z', comment: null, source: { kind: 'local' } }); }
  if (phase === 'fixing') { review = applyReviewerCommand(review, { type: 'request-changes', decidedAt: '2026-07-20T11:00:00Z', comment: null,
    findings: [{ id: reviewFindingId('F1'), summary: 'Repair the boundary', location: null }] }); }
  const mission = fixtureMission('task-1001', { review });
  return { mission, store: {
    load: async (id: string) => id === mission.id ? { kind: 'found' as const, mission, version: missionVersion(1) } : { kind: 'missing' as const },
    save: async () => { throw new Error('read only'); },
  } };
}

test('ReviewReadAdapter returns no Review without an authority', async () => {
  const adapter = new ConcreteReviewReadAdapter({ missionStore: null });
  assert.equal(await adapter.loadReview(missionId('task-9999')), null);
  assert.equal(await adapter.loadReviewApproval(missionId('task-9999')), null);
});

test('ConcreteReviewReadAdapter batch preserves stored and missing reviews', async () => {
  const { store, mission } = reviewStore();
  const adapter = new ConcreteReviewReadAdapter({ missionStore: store });
  const facts = await adapter.loadReviews([missionId('task-1001'), missionId('task-9999')]);
  assert.deepEqual(facts.get(mission.id), { review: mission.review, approval: null });
  assert.deepEqual(facts.get(missionId('task-9999')), { review: null, approval: null });
});

test('ReviewReadAdapter preserves recorded identities, phase, findings and approval time', async () => {
  for (const phase of ['reviewing', 'fixing', 'approved'] as const) {
    const { store, mission } = reviewStore(phase);
    const adapter = new ConcreteReviewReadAdapter({ missionStore: store });
    const review = await adapter.loadReview(mission.id);
    assert.deepEqual(review, mission.review);
    assert.equal(review!.rounds[0].reviewer, 'codex');
    assert.equal(review!.rounds[0].implementer, 'custom');
    const approval = await adapter.loadReviewApproval(mission.id);
    if (phase === 'approved') {
      assert.deepEqual(approval, { subject: review!.rounds[0].subject, approvedAt: '2026-07-20T11:00:00Z' });
    } else { assert.equal(approval, null); }
  }
});

test('ReviewReadAdapter surfaces corrupt and unavailable state without fallback (TASK-2821)', async () => {
  const { store, mission } = reviewStore();
  const broken = new ConcreteReviewReadAdapter({ missionStore: { ...store, load: async () => { throw new Error('offline'); } } });
  await assert.rejects(() => broken.loadReview(mission.id), /offline/);
  // @ts-expect-error Deliberately corrupt the port boundary.
  mission.review!.rounds[0].phase = 'rewiewing';
  await assert.rejects(() => new ConcreteReviewReadAdapter({ missionStore: store }).loadReview(mission.id), /Invalid review phase/);
});

// ---------------------------------------------------------------------------
// AgentReadAdapter tests
// ---------------------------------------------------------------------------

test('AgentReadAdapter loadAgentAvailability returns availability from blocklist snapshot', async () => {
  const blocklist = new MockBlocklistRepo();
  await blocklist.save({ agent: 'codex', blocked: false });
  await blocklist.save({ agent: 'claude', blocked: true, reason: 'rate-limited' });

  const adapter = new ConcreteAgentReadAdapter({
    rootDir: '/tmp',
    readAgentConfig: () => null,
    blocklistRepo: blocklist,
    knownAgentFamilies: [agentFamily('codex'), agentFamily('claude')],
    resolveTaskFile: () => ({ ok: false as const, matches: [] }),
  });

  const availability = await adapter.loadAgentAvailability();
  assert.equal(availability.length, 2);

  const codex = availability.find(a => a.family === 'codex');
  assert.ok(codex);
  assert.equal(codex!.block.kind, 'none');
  assert.equal(codex!.launcherAvailable, true);

  const claude = availability.find(a => a.family === 'claude');
  assert.ok(claude);
  assert.equal(claude!.block.kind, 'indefinite');
  assert.equal(claude!.block.reason, 'rate-limited');
});

test('AgentReadAdapter loadAgentAvailability handles timed blocks', async () => {
  const blocklist = new MockBlocklistRepo();
  const futureTime = new Date(Date.now() + 3600000).toISOString();
  await blocklist.save({ agent: 'gemini', blocked: true, until: futureTime, reason: 'cooldown' });

  const adapter = new ConcreteAgentReadAdapter({
    rootDir: '/tmp',
    readAgentConfig: () => null,
    blocklistRepo: blocklist,
    knownAgentFamilies: [agentFamily('gemini')],
    resolveTaskFile: () => ({ ok: false as const, matches: [] }),
  });

  const availability = await adapter.loadAgentAvailability();
  assert.equal(availability.length, 1);
  assert.equal(availability[0].block.kind, 'until');
  assert.ok(availability[0].block.untilMs > Date.now());
});

test('AgentReadAdapter reports the effective scope for the configured route and family overrides (px-0097.03)', async t => {
  const rootDir = registeredMkdtemp('px-exact-availability-');
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const blocklist = new MockBlocklistRepo();
  const route = { provider: 'console', model: 'deepseek' };
  await blocklist.save({ agent: 'custom', blocked: true, reason: 'overload', route });
  await blocklist.save({ agent: 'custom', blocked: true, reason: 'maintenance' });
  const configure = (provider: string) => fs.writeFileSync(path.join(rootDir, 'workflow.config.json'),
    JSON.stringify({ adapters: { agents: { models: { custom: `${provider}/deepseek` } } } }));
  configure('console');
  const localFile = path.join(rootDir, 'agents.local.json');
  const localOverride = (config: object) => fs.writeFileSync(localFile, JSON.stringify(config));
  localOverride({});
  const adapter = new ConcreteAgentReadAdapter({
    rootDir, blocklistRepo: blocklist, knownAgentFamilies: [agentFamily('custom')],
    readAgentConfig: () => readAgentConfig(undefined, { targetPath: localFile }),
  });
  const availability = async () => (await adapter.loadAgentAvailability())[0];

  assert.deepEqual((await availability()).block, { kind: 'indefinite', reason: 'maintenance' });
  assert.equal((await availability()).runtimeBlocked, true);
  assert.equal((await availability()).blockRoute, undefined);
  const unblockFamily = { blocklist: { custom: { blocked: false } } };
  localOverride(unblockFamily);
  assert.deepEqual((await availability()).block, { kind: 'indefinite', reason: 'overload' });
  assert.deepEqual((await availability()).blockRoute, route);
  assert.equal((await availability()).runtimeBlocked, true);
  localOverride({ ...unblockFamily, routeBlocklist: [{ agent: 'custom', ...route, blocked: false }] });
  assert.deepEqual((await availability()).block, { kind: 'none' });
  assert.equal((await blocklist.findByAgent('custom', route))?.blocked, true);

  localOverride(unblockFamily);
  configure('sibling');
  assert.deepEqual((await availability()).block, { kind: 'none' });
  localOverride({ ...unblockFamily, routeBlocklist: [{ agent: 'custom', provider: 'sibling', model: 'deepseek', blocked: true }] });
  assert.deepEqual((await availability()).blockRoute, { provider: 'sibling', model: 'deepseek' });
  assert.equal((await availability()).runtimeBlocked, undefined);
  localOverride({ routeBlocklist: [{ agent: 'custom', provider: 'sibling', model: 'deepseek', blocked: false }],
    blocklist: { custom: true } });
  assert.deepEqual((await availability()).block, { kind: 'indefinite', reason: null });
  assert.equal((await availability()).blockRoute, undefined);
});

test('AgentReadAdapter loadAssignedAgent returns agent from task file', async () => {
  const tmpDir = registeredMkdtemp('px-agent-test-');
  try {
    const taskFile = path.join(tmpDir, 'task-1001.md');
    fs.writeFileSync(taskFile, '---\nid: TASK-1001\nassignee: [codex]\n---\n', 'utf8');

    const adapter = new ConcreteAgentReadAdapter({
      rootDir: tmpDir,
      blocklistRepo: new MockBlocklistRepo(),
      knownAgentFamilies: [agentFamily('codex')],
      resolveTaskFile: () => ({ ok: true as const, taskFile, matches: [taskFile] }),
      getTaskAssignee: (f) => {
        if (f === taskFile) return 'codex';
        return null;
      },
    });

    const assigned = await adapter.loadAssignedAgent(missionId('task-1001'));
    assert.equal(assigned, 'codex');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AgentReadAdapter loadAssignedAgent returns null for missing task', async () => {
  const adapter = new ConcreteAgentReadAdapter({
    rootDir: '/tmp',
    blocklistRepo: new MockBlocklistRepo(),
    knownAgentFamilies: [agentFamily('codex')],
    resolveTaskFile: () => ({ ok: false as const, matches: [] }),
  });

  const assigned = await adapter.loadAssignedAgent(missionId('task-9999'));
  assert.equal(assigned, null);
});

test('AgentReadAdapter loadAgentAvailability returns empty blocklist as all available', async () => {
  const blocklist = new MockBlocklistRepo();

  const adapter = new ConcreteAgentReadAdapter({
    rootDir: '/tmp',
    readAgentConfig: () => null,
    blocklistRepo: blocklist,
    knownAgentFamilies: [agentFamily('codex'), agentFamily('claude'), agentFamily('gemini')],
    resolveTaskFile: () => ({ ok: false as const, matches: [] }),
  });

  const availability = await adapter.loadAgentAvailability();
  assert.equal(availability.length, 3);
  for (const agent of availability) {
    assert.equal(agent.block.kind, 'none');
    assert.equal(agent.launcherAvailable, true);
  }
});

// ---------------------------------------------------------------------------
// OperationLogReadAdapter tests
// ---------------------------------------------------------------------------

test('OperationLogReadAdapter loadOperationLog returns entries from SQLite snapshot', async () => {
  const history = new MockHistoryRepo();
  await history.append({
    eventType: 'migration-applied',
    eventData: JSON.stringify({ message: 'Applied migration 0001', agent: 'system' }),
    createdAt: '2026-07-20T10:00:00Z',
  });
  await history.append({
    eventType: 'import-completed',
    eventData: JSON.stringify({ message: 'Imported 5 records' }),
    createdAt: '2026-07-20T11:00:00Z',
  });

  const adapter = new ConcreteOperationLogReadAdapter({ historyRepo: history });
  const log = await adapter.loadOperationLog();

  assert.equal(log.length, 2);
  assert.equal(log[0].phase, 'migration-applied');
  assert.equal(log[0].message, 'Applied migration 0001');
  assert.equal(log[0].agent, 'system');
  assert.equal(log[1].phase, 'import-completed');
  assert.equal(log[1].message, 'Imported 5 records');
});

test('OperationLogReadAdapter loadOperationLog returns empty array for empty history', async () => {
  const history = new MockHistoryRepo();
  const adapter = new ConcreteOperationLogReadAdapter({ historyRepo: history });
  const log = await adapter.loadOperationLog();
  assert.equal(log.length, 0);
});

test('OperationLogReadAdapter loadOperationLog handles non-JSON eventData', async () => {
  const history = new MockHistoryRepo();
  await history.append({
    eventType: 'adapter-initialized',
    eventData: 'plain text data',
    createdAt: '2026-07-20T10:00:00Z',
  });

  const adapter = new ConcreteOperationLogReadAdapter({ historyRepo: history });
  const log = await adapter.loadOperationLog();

  assert.equal(log.length, 1);
  assert.equal(log[0].phase, 'adapter-initialized');
  assert.ok(log[0].message.includes('adapter-initialized'));
});

test('OperationLogReadAdapter loadOperationLog carries only the newest 256 entries, read without the full history (TASK-2681)', async () => {
  const history = new MockHistoryRepo();
  for (let index = 1; index <= BOARD_OPERATION_LOG_LIMIT + 5; index += 1) {
    await history.append({ eventType: 'step', eventData: JSON.stringify({ message: `m${index}` }), createdAt: '2026-07-20T10:00:00Z' });
  }
  const adapter = new ConcreteOperationLogReadAdapter({ historyRepo: history });
  const viaFindAll = await adapter.loadOperationLog();
  assert.equal(viaFindAll.length, BOARD_OPERATION_LOG_LIMIT);
  assert.equal(viaFindAll[0].message, 'm6');
  assert.equal(viaFindAll.at(-1)?.message, `m${BOARD_OPERATION_LOG_LIMIT + 5}`);

  let findAllCalls = 0;
  const bounded = Object.assign(Object.create(history), {
    findAll: async () => { findAllCalls += 1; return []; },
    findRecentLogEntries: async (limit: number) => (await history.findAll()).slice(-limit).map((entry) => ({
      id: entry.id ?? 0,
      eventType: entry.eventType,
      createdAt: entry.createdAt,
      message: (JSON.parse(entry.eventData) as { message: string }).message,
      agent: null,
      rawData: null,
    })),
  }) as OperationalHistoryRepository;
  const viaRecent = await new ConcreteOperationLogReadAdapter({ historyRepo: bounded }).loadOperationLog();
  assert.deepEqual(viaRecent.map((entry) => entry.message), viaFindAll.map((entry) => entry.message));
  assert.equal(findAllCalls, 0, 'a repository that can answer the newest entries is never asked for all of them');
});

test('the board log summarizes only uncached tail rows and publishes durable appends (PX-0089)', async t => {
  const db = new SqliteDatabaseAdapter();
  const row = (id: number, message: string) => ({
    id, message, event_type: 'rebound.repair', created_at: '2026-07-20T10:00:00Z',
  });
  let tail = [row(3, 'previous repair')];
  let inTransaction = false;
  const payloadsRead: number[][] = [];
  t.mock.getter(db, 'transactionOpen', () => inTransaction);
  t.mock.method(db, 'query', async (_sql: string, [cached, limit]: [string, number]) => {
    assert.equal(limit, BOARD_OPERATION_LOG_LIMIT);
    const cache = new Set<number>(JSON.parse(cached));
    payloadsRead.push(tail.filter(entry => !cache.has(entry.id)).map(entry => entry.id));
    return tail.map(entry => cache.has(entry.id) ? { id: entry.id } : entry);
  });
  const adapter = new ConcreteOperationLogReadAdapter({ historyRepo: new SqliteOperationalHistoryRepository(db) });
  const messages = async () => (await adapter.loadOperationLog()).map(entry => entry.message);

  assert.deepEqual(await messages(), ['previous repair']);
  assert.deepEqual(await messages(), ['previous repair']);
  inTransaction = true;
  tail.push(row(4, 'rolled back'));
  assert.deepEqual(await messages(), ['previous repair', 'rolled back']);
  inTransaction = false;
  tail[1] = row(4, 'committed repair');
  assert.deepEqual(await messages(), ['previous repair', 'committed repair']);
  tail = [];
  assert.deepEqual(await messages(), []);
  assert.deepEqual(payloadsRead, [[3], [], [3, 4], [4], []]);
});

// ---------------------------------------------------------------------------
// GitReadAdapter tests
// ---------------------------------------------------------------------------

test('GitReadAdapter loadRepositoryId returns configured repository id', async () => {
  const adapter = new ConcreteGitReadAdapter({
    rootDir: '/tmp/repo',
    repositoryId: repositoryId('my-repo'),
    gitRunner: () => ({ status: 1, stdout: '', stderr: 'error' }),
  });

  const id = await adapter.loadRepositoryId();
  assert.equal(id, 'my-repo');
});

test('GitReadAdapter loadRepositoryId extracts name from git remote URL', async () => {
  const adapter = new ConcreteGitReadAdapter({
    rootDir: '/tmp/repo',
    gitRunner: (args) => {
      if (args.includes('remote.origin.url')) {
        return { status: 0, stdout: 'git@github.com:user/parallix.git', stderr: '' };
      }
      return { status: 1, stdout: '', stderr: 'not found' };
    },
  });

  const id = await adapter.loadRepositoryId();
  assert.equal(id, 'parallix');
});

test('GitReadAdapter loadRepositoryId falls back to directory name', async () => {
  const adapter = new ConcreteGitReadAdapter({
    rootDir: '/tmp/my-project',
    gitRunner: () => ({ status: 1, stdout: '', stderr: 'no remote' }),
  });

  const id = await adapter.loadRepositoryId();
  assert.equal(id, 'my-project');
});

test('GitReadAdapter loadHeadCommit returns HEAD sha', async () => {
  const adapter = new ConcreteGitReadAdapter({
    rootDir: '/tmp/repo',
    gitRunner: (args) => {
      if (args.includes('rev-parse') && args.includes('HEAD')) {
        return { status: 0, stdout: 'abc123def456\n', stderr: '' };
      }
      return { status: 1, stdout: '', stderr: 'error' };
    },
  });

  const sha = await adapter.loadHeadCommit();
  assert.equal(sha, 'abc123def456');
});

test('GitReadAdapter loadHeadCommit returns empty string on git error', async () => {
  const adapter = new ConcreteGitReadAdapter({
    rootDir: '/tmp/repo',
    gitRunner: () => ({ status: 1, stdout: '', stderr: 'not a git repo' }),
  });

  const sha = await adapter.loadHeadCommit();
  assert.equal(sha, '');
});

test('OperationLogReadAdapter preserves only explicit producer progress identities (TASK-2719)', async () => {
  const history = new MockHistoryRepo();
  await history.append({ eventType: 'run', eventData: JSON.stringify({ operationId: 'producer', sequence: 7, message: 'same' }), createdAt: '2026-10-06T10:00:00Z' });
  await history.append({ eventType: 'run', eventData: JSON.stringify({ operationId: 'producer', message: 'same' }), createdAt: '2026-10-06T10:00:00Z' });
  const log = await new ConcreteOperationLogReadAdapter({ historyRepo: history }).loadOperationLog();
  assert.equal(log[0].operationId, 'producer');
  assert.equal(log[0].sequence, 7);
  assert.equal(log[1].sequence, undefined);
  assert.notEqual(log[1].operationId, 'producer');
  const bounded: OperationalHistoryRepository = {
    ...history,
    findAll: async () => { throw new Error('full read forbidden'); },
    findByType: async () => [], append: async () => {}, clear: async () => {},
    findRecentLogEntries: async () => [{ id: 9, eventType: 'run', createdAt: '2026-10-06T10:00:00Z', message: 'same', agent: null, rawData: null, operationId: 'producer', sequence: 7 }],
  };
  assert.equal((await new ConcreteOperationLogReadAdapter({ historyRepo: bounded }).loadOperationLog())[0].sequence, 7);
});
